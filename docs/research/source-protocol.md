# 一条群消息怎样成为可核验的义务：Source、Capability 与 Agent 协议草案

研究日期 2026-12-03。面向单个工程师的本地 chief，以及与它协作的其他 owner 的 chief。下文的“契约”“首期”和示例均为本项目提案。平台行为在相应段落给出一手来源；本机只核对了 CLI help 与静态 schema。场景中的人名、消息、状态和时间都是示例，未调用业务系统或执行线上审批。

## 1. 从使用者能看到的两样东西开始

**Ledger 回答“我欠谁什么，凭什么说办完了”；Conversation 回答“谁在什么上下文说了什么，接下来谁可以回应”。** 后端可以同时有几十个查询插件，用户仍然只需要看这两个入口。

| 契约 | 一个实例对外负责什么 | 在 BOE 故障里问它什么 | 谁对答案负责 |
|---|---|---|---|
| Source | 定位 participant、列会话和成员、读事件、恢复、发消息；有些会话支持 open、steer、interrupt | “前端 agent 在这个群的哪个话题发了什么？” | Source 能证明相应身份在此处发过这条消息 |
| Capability | 在指定 owner 身份下对指定实体执行类型化的 Query 或 Act | “我的日志系统是否查到这条 trace 的 500？” | Capability 记录查询身份、对象、字段、时间、覆盖范围和出处 |
| Agent | 作为具名 participant 参与会话，按 owner 授权接收请求，选择允许的 Capability，决定哪些字段可以回复 | “请后端 chief 查一下，前端只需要状态码” | 执行、披露与对外发言分别由该 agent 的 owner 控制 |

**判别方法。** 飞书审批机器人说“请同意”时，Source 是飞书 IM，participant 是审批 bot，待查实体是 approval task。收到卡片可以安排 Query；只有 owner 身份下的审批查询能证明“当前轮到我”。同一个 lark-cli 可以驱动 IM Source 和审批 Capability。普通 bot 没有本协议的 Agent manifest 时，仍能作为 participant 出现。

**与记忆设计的接口。** 沿用 SQLite 中的 event、probe_run、observation、entity_state、obligation 和 evidence。旧设计的 `source_id` 继续充当“数据来自哪里”的 provenance key，协议注册表另标 `source | capability | agent`；例如 Observation.source 可以指向 Capability 实例。一个 peer 同时有 Agent ID 和所在 Source 的 participant 地址。Hot 保留事实与有效期，Warm 保留几周内的协作 episode，Cold 保留经 owner 确认的身份关系、偏好、规则和 playbook。[本仓库的记忆架构 §3–6](./memory-architecture.md)

### 一个容易被忽略的区别

八个人在群里讨论 BOE 接口回归。前端同事点发送，让她的 chief 报告“API /x returns 500 on BOE”，七位同事都能看到。对于前端，这是她在 09:01 的查询结果；对后端，这是一条可归属给前端 agent 的报告。后端在 09:04 用自己的身份复查得到第二个 Observation。两条证据应该共存。即使后端返回 200，也需先看它查的是同一条 trace，还是三分钟后的一次新请求。

Ledger 的 direction 以查看者为基准。小林答应排查，记作小林的 `i_owe`；若小周需要追踪“小林欠我一份诊断”，可记为她的 `owed_to_me`；若小周自己的联调义务被后端诊断阻塞，可在该项上记 `waiting_on`。后两种视角可引用同一个请求，不因一条群消息同时制造三条义务。

同样，code agent 回答“patch 写好了”，只能证明它在自己的 turn 中给出了结果。Ledger 可以立刻挂上 patch 草稿；“已合入”“该版本已部署到 BOE”“新请求已恢复”分别需要相应证据。产品由此能回答用户最关心的追问：“还差哪一步，谁在等谁？”

## 2. 哪些协议值得照用

“可借用”列给出能直接进入 adapter 或状态机的字段；最后一列是本项目在映射时要自己承担的责任。协议同名处特意写全称。

| 先例 | 能映射到哪里；可借用的字段或行为 | 契约缺口与采用决定 |
|---|---|---|
| MCP，当前稳定修订 2026-07-28 | 工具的 `name/inputSchema/outputSchema`、`tools/call` 和 `structuredContent` 适合包住 Capability；资源的 `uri` 可定位证据。当前版本按请求声明版本，可用 `server/discover` 查询支持项。 | tool annotation 是提示。只有本机审过的操作及参数映射才能注册为 Query；执行权限来自 owner。resource 列表也不能充当有成员和历史的 Conversation。[版本规则](https://modelcontextprotocol.io/specification/versioning) · [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) |
| MCP 订阅与 sampling | 当前用 `subscriptions/listen` 的 `resourceSubscriptions` 订资源变更；此前的 `resources/subscribe` 属于旧修订。sampling 允许服务端请求客户端模型参与推理，在当前修订已标 deprecated。 | 订阅只安排刷新；一次通知不能更新 `last_confirmed_at`。首期不借 sampling 把用户上下文交给 peer，也不用 MCP 订阅代替消息历史游标。[修订说明](https://blog.modelcontextprotocol.io/posts/2026-07-28/) · [Go SDK 订阅字段](https://go.sdk.modelcontextprotocol.io/protocol/) · [Sampling](https://modelcontextprotocol.io/specification/2026-07-28/client/sampling) |
| A2A，1.0 系列 | Agent Card 的 `skills`、接口和安全声明适合做发现；`Message.messageId/contextId/taskId`、`Task.status` 和 `Artifact.artifactId/parts` 适合有交付物的委托。Send Message 可以直接回 Message，也可以回 Task；可轮询、订阅 Task 或配置 webhook。 | Card 上的 skill 描述不证明调用权。把 `contextId` 绑定到双方会话，把 `taskId` 挂在某项请求上；一个群里有多个 owner 时还需要成员、寻址、认领和群历史。webhook 要有可达的回调端点。[规范 §§3–4](https://a2a-protocol.org/latest/specification/) · [发布记录](https://github.com/a2aproject/A2A/releases) |
| Agent Client Protocol，Zed 等维护 | v1 的 `session/new`、可选 `session/load`、`session/prompt`、`session/update`、`session/cancel` 对应编程会话建立、历史、输入、流更新、取消；载入可回放 session 更新。 | 适合另一个 code-runtime Source。客户端与 coding agent 之间的权限请求不能替代跨 owner grant；按 adapter 声明能否加载历史，不承诺每段流式文本都可重播。[Session setup](https://agentclientprotocol.com/protocol/v1/session-setup) · [Prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) |
| Agent Communication Protocol，IBM/BeeAI | OpenAPI 的 run、`AwaitRequest/AwaitResume` 和有 `content_type` 的 message part 对应“工作暂停等输入”及产物类型。该项目已并入 A2A。 | 借等待原因与结构化 part；一个 run 没有表达飞书群成员或个人 SLA 的语义。无需同时实现两套 agent-to-agent 服务。[项目说明](https://github.com/i-am-bee/acp) · [原 OpenAPI](https://github.com/i-am-bee/acp/blob/main/docs/spec/openapi.yaml) |
| Matrix Client-Server | room、sender、event、thread relation 很接近 Source。照用 `since ← 上次 next_batch`；`limited` 表示 timeline 可能缺一段，可从 `prev_batch` 向旧历史翻页。发送的 `txnId` 由客户端分配。 | 可恢复的边界属于已认证的同步流。`next_batch` 与消息 ID 各司其职；Feishu adapter 只能在本地为已落盘事件提供同等读法。[同步与发送规范](https://spec.matrix.org/latest/client-server-api/) |
| Matrix Application Service / bridge | namespace、虚拟用户、带 transaction ID 的投递让 bridge 在房间里保留第三方发言者；桥可用 appservice 身份在注册范围内 masquerade。 | 借“原网络的身份 → 本地 participant”的显式映射。个人 chief 要让群员看见 agent 在代谁发言，不能从 bridge 的 puppeting 推出使用同事账号的权力。[Appservice 身份断言](https://spec.matrix.org/latest/application-service-api/#identity-assertion) · [ghost 与 puppet](https://matrix.org/docs/matrix-concepts/elements-of-matrix/) |
| ActivityPub | Actor 的 `id/inbox/outbox`、Activity 的 `id/actor/to/cc` 和按 ID 去重适合思考跨节点寻址；服务器按收件人投递。 | 可借稳定 ID 和显式受众；给某个房间投递成功只证明载体收件。首期没有要发布的全网 Actor 目录，也不提供公开 outbox。[W3C Recommendation §§3、5、7](https://www.w3.org/TR/activitypub/) |
| AT Protocol | 持久 DID 与可变 handle 双向绑定；Lexicon 用 NSID 描述 record、query、procedure 等形态。事件流按服务端序列与 cursor 恢复，仓库同步有自己的记录身份。 | 借命名空间、稳定主体和“游标只对签发端有效”。本地 Person 可用不透明 ID；无需为同事搭建 DID 或复制公开仓库。[Handle](https://atproto.com/specs/handle) · [Lexicon](https://atproto.com/specs/lexicon) · [Event Stream](https://atproto.com/specs/event-stream) · [Sync](https://atproto.com/specs/sync) |
| XMPP MUC | room 内 occupant 地址使用 room JID 加 nick；房间角色、affiliation 及真实 JID 的可见性分开处理。 | 借“此人在这个房间的席位”。昵称和临时角色都不能直接归并到 canonical Person。[XEP-0045](https://xmpp.org/extensions/xep-0045.html) |
| Airbyte | `discover` 返回 stream 与 schema；`read(config,catalog,state)` 输出记录和 state。可用 `stream_descriptor/stream_state` 或 GLOBAL checkpoint，由接收端按写入进度确认。 | 借每个已授权流独立 checkpoint、把状态内容留给 adapter。记录复制缺少参与者、回复、发送语义；可复用其同步纪律。[Airbyte Protocol](https://docs.airbyte.com/platform/understanding-airbyte/airbyte-protocol) |
| Singer | Tap 声明 `SCHEMA(stream,schema,key_properties)`，输出 `RECORD` 与 `STATE.value`，后者可再喂给 Tap。 | 借稳定业务主键与不透明 bookmark。按更新时间增量时，本方另加重叠窗口、同时间多 ID 去重和删除对账；协议里的 STATE 本身没有证明云端完整历史。[Singer specification](https://github.com/singer-io/getting-started/blob/master/docs/SPEC.md) |
| Nango unified API | 不同 provider 可映射到自定义 model；官方例子按 `providerConfigKey/connectionId/model` 分页读 `records/next_cursor`，sync 可保存上游 checkpoint。 | 借每个 owner connection 独立偏移、保留原生字段和自定义映射。同名 status 可能分别描述审批实例与人手上的 task，统一 schema 必须写明对象；本项目不集中托管连接凭证。[Unified API](https://nango.dev/platform/unified-api) · [字段映射与双层游标示例](https://nango.dev/blog/how-to-build-api-integrations-with-custom-objects-and-field-mappings) |
| Kubernetes list-watch / informer | list 的 `resourceVersion` 用于起 watch；`410 Gone` 后重新 list；`BOOKMARK` 是进度。informer resync 把缓存对象再次交给 handler，无需向权威存储发请求。 | 照用“发现、监视、失联后对账”生命周期。resync 可重算临期排序；只有成功远端 Query 能刷新事实。普通 CLI 没有声明 snapshot/watch 衔接时保留覆盖缺口。[API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/#efficient-detection-of-changes) · [client-go SharedInformer](https://pkg.go.dev/k8s.io/client-go/tools/cache#SharedInformer) |
| Codex app-server | `thread/start`、`thread/resume`、`turn/start`、`turn/steer`、`turn/interrupt`、`item/started`、delta、`item/completed`、`turn/completed` 可直接作为 Source 生命周期；steer 带 `expectedTurnId`。持久历史支持分页读取。 | thread 对应持续的 Conversation；turn 是一次执行；item 可能是人类输入、工具活动或 agent 输出。保留 native ID，将 UI 增量与最终证据分开。协议以运行 binary 的 schema 为准。[官方指南](https://developers.openai.com/codex/app-server/) · [app-server 源码说明](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) · [生成的通知类型](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ServerNotificationEnvelope.ts) |

### Conversation 到底多提供了什么

一个 Conversation 有稳定地址、participant 集、可寻址的回复上下文、随时间增长的事件流和可见范围。Source 负责交付，Agent 占用其中一个席位。群是 conversation，群里的 thread 是可选子地址；一个 Codex thread 本身就是 conversation。可选的 turn 表示有开始/结束的一次执行。不能为每句人类聊天虚构一个 turn，也不能把 code agent 的每次工具调用渲染成群消息。

| 同一 envelope 的三种用法 | 必须保留的关系 | 何时结束 |
|---|---|---|
| 人问人“你能查 BOE 吗？” | 发言人、提及对象、所在群、原消息 | 消息已投递；是否承诺承担由后续发言决定 |
| 前端 chief 请后端 chief 查日志 | 同一组字段，再加 request ID、目标 agent、回复受众、到期时间 | 一次请求可完成、拒绝或过期；群里的讨论可以继续 |
| 后端 chief 委托 code agent 给修复草稿 | 新 conversation 的父请求及本地 Obligation 引用；子会话有多个 turn/item | turn 可以被打断，用户可以在同一 thread 新开一轮 |

A2A 可以把一个工程委托表示为 Task，从 WORKING 进入 INPUT_REQUIRED，收到答复后继续，最后附 Artifact；终态 Task 拒绝继续收消息，同一 context 还可以开始新工作。其 Message role 描述 client/server 方向，同一 Task 可有多个观察流。由此推论，多个订阅者并不足以回答“群里谁是负责人”。chief 保存 `(peer, contextId, taskId) → (conversation, request, obligation?)`，任务完成只更新请求进度。[A2A 生命周期、消息角色与多流](https://a2a-protocol.org/latest/specification/)

## 3. 本地协议 1.0 草案

以下 TypeScript 定义描述 wire object 与 adapter 方法。所有 ID 都是不透明字符串；时间采用带时区的 RFC 3339，示例统一 UTC。简写 ID 便于追踪。字段为本项目命名，只有标出“原生”的字段说明描述平台报文。[RFC 3339 §5.6](https://www.rfc-editor.org/rfc/rfc3339#section-5.6)

### 3.1 共用类型、manifest 与错误

```ts
type ID = string
type Instant = string
type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Schema = Record<string, Json>
type Risk = "low" | "medium" | "high"
type ErrorCode = "UNSUPPORTED" | "BAD_INPUT" | "AUTH_REQUIRED" | "FORBIDDEN"
  | "NOT_FOUND" | "RATE_LIMITED" | "UNAVAILABLE" | "CURSOR_EXPIRED"
  | "GAP" | "CONFLICT" | "NEEDS_OWNER" | "OUTCOME_UNKNOWN"
interface Fault {
  code: ErrorCode
  request_id: ID
  detail: string                 // 可向当前调用方展示的最少信息
  retry_after_s?: number
  reconcile_ref?: ID
}
type Result<T> = { ok: true, value: T } | { ok: false, error: Fault }
interface Manifest {
  protocol: "1.0"
  kind: "source" | "capability" | "agent"
  id: ID
  owner: ID
  entity_types: string[]
  features: string[]
  auth: { mode: "owner_user" | "owner_app" | "local_runtime" | "bound_peer",
          scopes: string[] }[]
  limits: { bucket: string, max_in_flight: number, per_minute?: number }
}
interface ExternalID {
  network: string
  authority: string              // tenant、workspace、runtime 等的限定域
  namespace: string              // 如 open_id@app、union_id@developer
  value: string
}
interface Actor {
  participant: ID
  kind: "human" | "agent" | "bot" | "system"
  on_behalf_of?: ID              // 只有当前接收端已验证的绑定才能写入
}
interface Address { source: ID, conversation: ID, thread?: ID }
interface RequestContext {
  request_id: ID
  actor: Actor
  executor_owner: ID
  address?: Address
  grant_ref?: ID
  owner_decision_ref?: ID        // 本机查验；peer 不能自行签发
}
interface Page<T> { items: T[], next_page?: string }
```

`Manifest.owner` 指该本地安装归谁控制。只向已配对对象生成经筛选的 manifest 视图，凭据以本机私有引用绑定。每个方法的实际身份来自认证上下文；外部 JSON 的 actor、owner、risk 都要重建或对照本机注册表。限流字段是本机预算，服务端返回的限流优先；预算不代表厂商承诺的吞吐量。

| 错误 | 解释与恢复（适用于三个契约） |
|---|---|
| BAD_INPUT / UNSUPPORTED | 参数、主版本或必需 feature 不匹配；返回受支持的版本或字段，停止该请求 |
| AUTH_REQUIRED / FORBIDDEN / NOT_FOUND | 分别处理重登、主体无权、实体查无；peer 无可见权时统一不可见。本地失败记录进 probe_run，保留既有 verified state |
| RATE_LIMITED / UNAVAILABLE | 按 owner × adapter × 身份分桶，尊重 retry_after_s 并退避；安全 Query 允许重试 |
| CURSOR_EXPIRED / GAP | 前者起新一轮快照；后者记录丢失范围和可恢复程度，见 §4 |
| CONFLICT / NEEDS_OWNER | 旧 revision、旧 assignee 或同键异参时需要读回；需主人决定时仅建本地草案 |
| OUTCOME_UNKNOWN | 已发出的写请求无确定回执；查同一意图和相同目标。重试界限见 §4 |

风险按操作后果声明。例如发送一般项目更新可定 low，指派他人任务可定 medium，审批同意可定 high。外部可见的低风险写入同样需要 owner 明确决定；本期业务 Act 实现只接受 prepare，act 返回 NEEDS_OWNER 或 UNSUPPORTED，引导 owner 在原系统处理。

版本策略：外层 `protocol` 主版本不匹配时拒绝解析；同一主版本接受可选新增字段，未知内容仅以可读文本显示。新增会执行的操作、风险、数据级别或必需 feature 均需本机显式支持。operation 带独立版本和输入/输出 schema；adapter 与 native API 版本在本地审计中分列。

### 3.2 Source：谁能在哪个会话发言

```ts
interface Participant { id: ID, kind: Actor["kind"], aliases: ExternalID[] }
interface Conversation {
  address: Address
  kind: "group" | "dm" | "agent_session"
  parent?: Address
  membership: "complete" | "partial" | "unknown"
}
type Part =
  | { type: "text", text: string }
  | { type: "entity_hint", entity: ID, label: string }
  | { type: "observation", observation: Observation }
  | { type: "request", request: PeerRequest }
  | { type: "control", work_id: ID, revision: number, previous_decision?: ID,
      op: "claim" | "assign" | "handoff" | "accept" | "stop", target?: ID }
  | { type: "artifact", ref: ID, media_type: string, digest?: string }
interface Envelope {
  protocol: "1.0"
  id: ID                         // 规范化的逻辑事件 ID
  type: "message.created" | "message.edited" | "message.redacted"
      | "membership.changed" | "turn.started" | "turn.completed"
      | "item.completed" | "work.control"
  address: Address
  actor: Actor
  to: ID[]                       // 空数组表示向当前会话发言；受众仍是整间房
  occurred_at: Instant
  recorded_at: Instant
  parts: Part[]
  native: Record<string, string> // 经 allowlist 的原生标识，不含 token
  reply_to?: ID
  root_id?: ID                   // 跨会话传播链的起点
  cause_id?: ID                  // 直接导致本事件的上一事件
  request_id?: ID
  hop?: number
}
interface Batch {
  events: Envelope[]
  next_batch: string
  coverage: "complete" | "partial"
  covered_from?: Instant
  gap?: { stream: ID, from?: Instant, to?: Instant, reason: string }
}
interface SendIntent {
  address: Address
  to: ID[]
  parts: Part[]
  idempotency_key: ID
  reply_to?: ID
  root_id?: ID
  cause_id?: ID
  request_id?: ID
  hop?: number
}
interface Source {
  manifest(): Manifest & {
    kind: "source", resume: "native" | "local_journal",
    recovery: "history" | "snapshot" | "none"
  }
  conversations(page?: string): Promise<Result<Page<Conversation>>>
  members(at: Address, page?: string): Promise<Result<Page<Participant>>>
  resolve(id: ExternalID): Promise<Result<Participant>>
  sync(stream: ID, since?: string): Promise<Result<Batch>>
  history(at: Address, page?: string): Promise<Result<Page<Envelope>>>
  send(ctx: RequestContext, intent: SendIntent): Promise<Result<{ message: ID }>>
  open?(ctx: RequestContext, participants: ID[], key: ID, parent?: Address): Promise<Result<Address>>
  control?(ctx: RequestContext, at: Address, turn: ID,
           op: "steer" | "interrupt", key: ID, input?: Part[]): Promise<Result<ID>>
}
```

每个 Source 实现收发接口。安装缺少发送权限时仍可读，`send` 返回 FORBIDDEN 或 NEEDS_OWNER。首期对外发言要由 owner 在本机确认目标、受众、内容；群内 `to` 只控制谁应回答，不缩小实际读者。Codex 的首次输入映射为 turn/start。此时 send 回执引用本地输入事件，native turn ID 另存，用于后续 steer。IM 可不支持 open/control；成员不完整要标 partial，不能把未返回者当作退群。原生网络没有 root/cause/hop 字段时，配对 adapter 将它们放入 owner 预览过的结构化消息内容；文字模式下缺少这些字段就按普通发言处理。

### 3.3 Capability：一次操作的输出如何成为证据

```ts
interface Observation {
  id: ID
  subject: ID
  field: string
  value: Json
  observed_at: Instant
  source: ID                     // 签发者限定下的 Capability 实例
  ttl_s: number
  observer: ID                   // 实际进行该次核验的 participant
  source_updated_at?: Instant
  revision?: string
  evidence_ref?: ID              // 只在获准的观察域内可解析
}
interface Operation {
  name: string
  version: number
  entity_type: string
  inputSchema: Schema
  outputSchema: Schema
  required_scopes: string[]
  auth_mode: Manifest["auth"][number]["mode"]
}
type QueryOp = Operation & { kind: "query", mode: "list" | "get" }
type ActOp = Operation & { kind: "act", risk: Risk, preconditions: string[] }
interface QueryResult {
  probe_run: ID
  observations: Observation[]
  next_page?: string
  coverage: "complete" | "partial"
}
interface ActIntent {
  operation: string
  version: number
  subject: ID
  args: Record<string, Json>
  risk: Risk
  expected: Record<string, Json>
  idempotency_key: ID
}
interface Capability {
  manifest(): Manifest & { kind: "capability", operations: (QueryOp | ActOp)[] }
  query(ctx: RequestContext, operation: string, version: number,
        args: Record<string, Json>, page?: string): Promise<Result<QueryResult>>
  prepare(ctx: RequestContext, intent: ActIntent):
    Promise<Result<{ draft: ID, digest: string, expires_at: Instant }>>
  act(ctx: RequestContext, draft: ID, digest: string):
    Promise<Result<{ receipt: ID, readback_subject: ID }>>
}
```

Query 只能走注册的 typed handler，参数拒绝任意命令、任意 URL 和未经声明的额外字段。list 支持发现“没人提过但轮到我”的实体；缺字段表示未知，显式的 null 仅在 schema 允许时表达“已确认空值”。部分列表、无权、超时都不能推导“已完成”。prepare 是本地草稿；执行时校验原始目标、参数摘要、有效期、动作版本、风险、受权人、权威状态和 owner 决定，任一变化要求重新决策。

Hot 写入把同次 Query 的多条 field/value 按实体和相同覆盖范围打包为 `observation.fields`；每个成功的 Query 都留下可重建该次归一化答案的 probe_run 与事实引用。相同字段值无需重复存正文，成功复核时间仍能前移；空结果也记录查询过滤、分页是否耗尽、结果数量和时间。不同可见字段集、不同 principal 的读不能互相“续鲜”。跨 owner 的 trust、`recorded_at` 与分类由接收端附加到证据记录，发送者只声明它观察到了什么。[记忆架构 §1、§3–5](./memory-architecture.md)

### 3.4 Agent：如何接收跨 owner 的工作

```ts
interface PeerRequest {
  id: ID
  target_agent: ID
  operation: string
  version: number
  args: Record<string, Json>
  subject: ID
  intent: "query" | "act"
  purpose: string
  return_fields: string[]
  reply_address: Address
  expires_at: Instant
  grant_ref?: ID
}
interface Grant {
  id: ID
  issuer_owner: ID
  executor_agent: ID
  authenticated_peer: ID
  operation: string
  version: number
  subjects: ID[]
  allowed_args: Record<string, Json>
  fields: string[]
  audience: Address
  purpose: string
  expires_at: Instant
  max_uses: number
  delegable: false
}
interface Agent {
  manifest(viewer: ID): Manifest & {
    kind: "agent", participant: ID, addresses: Address[],
    offers: { operation: string, version: number, intent: "query" | "act" }[]
  }
  receive(ctx: RequestContext, envelope: Envelope):
    Promise<Result<{ request_id: ID, state: "recorded" | "needs_owner" | "declined" }>>
  status(ctx: RequestContext, request_id: ID):
    Promise<Result<{ state: string, disclosed_artifacts: ID[] }>>
  cancel(ctx: RequestContext, request_id: ID): Promise<Result<{ state: string }>>
}
```

receive 是面向有 request part 的入站方法，普通聊天依旧走 Source.sync。status 只读该请求获准公开的字段。首期可用本地映射读取上次已披露状态；跨设备回答仍经 Source.send。cancel 只影响该 peer 自己可取消的请求，显式 cancel 不回滚已经执行的业务动作。团队 Agent 采用同一接口，有自己的 participant、授权主体与请求记录。成员 grant 的并集不成为团队权力；转发给成员是一条新的、要单独授权的会话请求。

三个 manifest 的最小实例（限额均为示例本地值；公开 Agent 视图只列该 viewer 能请求的操作）：

```json
[
  {
    "protocol":"1.0","kind":"source","id":"fs:back","owner":"person:back",
    "entity_types":["participant","conversation","message"],
    "features":["members","mention","send","history"],"resume":"local_journal","recovery":"history",
    "auth":[{"mode":"owner_app","scopes":["im:message.group_at_msg.include_bot:readonly","im:message:send_as_bot"]},
            {"mode":"owner_user","scopes":["im:message:readonly","im:message.group_msg:get_as_user"]}],
    "limits":{"bucket":"fs:back:im","max_in_flight":1,"per_minute":12}
  },
  {
    "protocol":"1.0","kind":"capability","id":"cap:back:codebase","owner":"person:back",
    "entity_types":["merge_request"],"features":["get"],"auth":[{"mode":"owner_user","scopes":[]}],
    "limits":{"bucket":"back:codebase","max_in_flight":2},
    "operations":[{"name":"codebase.mr.get","version":1,"entity_type":"merge_request","kind":"query","mode":"get",
      "auth_mode":"owner_user","required_scopes":[],
      "inputSchema":{"type":"object","properties":{"repo":{"type":"string"},"number":{"type":"integer","minimum":1}},
        "required":["repo","number"],"additionalProperties":false},
      "outputSchema":{"type":"object","properties":{"state":{"type":"string"}},"required":["state"],"additionalProperties":false}}]
  },
  {
    "protocol":"1.0","kind":"agent","id":"agent:back","owner":"person:back",
    "participant":"agent:back","entity_types":["log_trace"],"features":["receive","status","cancel"],
    "auth":[{"mode":"bound_peer","scopes":[]}],"limits":{"bucket":"back:peer:front","max_in_flight":1},
    "addresses":[{"source":"fs:back","conversation":"oc_demo"}],
    "offers":[{"operation":"logs.trace.get","version":1,"intent":"query"}]
  }
]
```

示例中 bot 订阅定向 @，owner_user 仅在 owner 特选且获准的群里回读历史，两个身份各持一个独立的上游 checkpoint；发言一律使用声明的 bot 身份。注册时实测 history 权限后才加入有效 feature，否则降为仅有本地 journal。[飞书群历史权限](https://open.feishu.cn/document/server-docs/im-v1/message/list.md)

空 scopes 表示示例没有可声明的 OAuth scope 字符串；适配器仍须验证本人的登录身份以及对象级 ACL。Capability 的 outputSchema 约束 Query 返回的归一化业务字段，再拆为 Observation。

## 4. 投递、断线和新鲜度是三套进度

**先区分三个问题。** `next_batch` 表示“本地消费到了哪批事件”；`next_page` 表示“同一查询还有哪页没有读”；`last_confirmed_at` 表示“什么时候用自己的权威查询验证过这个字段”。例如 10:05 将昨天的审批卡片补入 Journal，只会推进第一项。下一次查审批任务详情成功后才能推进第三项。

首次 sync 不传 since，从该安装获准的初始窗口构建 baseline，返回第一批及 next_batch，并注明最早覆盖时间。没有业务事件的批次也可返回进度。只有本地 journal 承诺对保留期内的已接纳事件至少一次投递；上游是否漏投须由覆盖记录单独说明。

1. 每个 owner 本机先把原生推送写入 durable inbox，在允许的最早时点 ACK；后台归一化。落库与 ACK 之间崩溃允许重复投递。入站鉴权、租户和安装身份检查在接纳原始消息前完成；保留的 raw 由数据级别决定。
2. 单次 SQLite 事务内按逻辑事件键去重、更新可重建的 projection、写入 evidence 并 CAS 推进消费 checkpoint。事务失败则重读旧批次。同一分区只允许一个 writer；重复 worker 先比较旧 checkpoint。
3. cursor 绑定 owner、安装、principal、分区、过滤器版本、journal epoch，签发给该消费者，内容不由 caller 解析。Source 可跨群按本机到达顺序分页，不能由此声称不同群之间存在因果顺序。换身份或扩大 scope 时从新覆盖范围建 checkpoint。
4. 独立于本地消费，维护上游覆盖记录。重连先恢复监听并缓冲实时事件，再取固定截止时间内的历史或快照，与旧水位重叠；按事件键合并，再清空缓冲。没有共同快照边界时显式记 partial，可按每个群逐次收敛。
5. event gap 无法回填时保存已知时间范围和原因。历史页只返回现在可见的消息时，只修复当前视图；已被删除的消息、撤权前的历史和流式 delta 可能永久缺失。界面显示“此段记录不完整”。一段时间没看到回复不自动生成“对方没回”。
6. `send/act/open` 先在 owner 本机写唯一意图、固定目标、参数摘要和 outbox 状态，再提交一次。相同 key 相同摘要读回既有回执；相同 key 不同摘要返回 CONFLICT。收到超时先对账，进入 OUTCOME_UNKNOWN 时禁止后台换 key 重试。没有远端去重或可查询的关联键，就让人核对。
7. 发送成功的 message ID、业务写入的 receipt、经重新查询得到的 Observation 分开保存。比如审批响应成功后仍须检查同一个 `instance_code + task_id`，不能把整条审批流直接标为通过。

| Adapter | 入站主键与恢复 | 证据能说明什么 |
|---|---|---|
| 飞书 IM | 创建按该安装限定的 `message_id` 去重；官方明确提醒不要依赖 `event_id` 做消息去重。保留 `event_id` 作投递追踪。编辑/撤回单独按消息 ID、变化类型和原生版本或稳定变更摘要记账。历史按 `chat/thread` 分页，固定时间窗与排序。发送接口 `uuid` 的服务端去重窗口为 1 小时。 | 本机 journal 提供持久 cursor。官方历史 API 的 `page_token` 只承接一次分页，首期不依赖服务器为客户端重播漏掉的推送。超过发送去重期且回执不明的意图继续等待对账。[接收规范](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) · [历史与权限](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) · [发送去重窗口](https://open.feishu.cn/document/server-docs/im-v1/message/create.md) |
| Codex Source | 以 runtime 实例 + threadId + turnId + item ID + 生命周期阶段定位持久事件；delta 只供显示，用最终 item 覆盖临时文本。断线后先订回活跃 thread、分页对照 `thread/turns/list` 的持久 turn/item；能力不足时按该 binary 支持的 thread/read 历史模式读回。 | 页游标与活跃通知分两条路径。缺失的中间 delta 记作 gap；能读回同一最终 item 时可恢复其内容。steer 校验 expectedTurnId；对超时的 turn/start 查原 thread，不能证明是哪一轮便不启动第二轮。[原生读历史、控制与事件](https://developers.openai.com/codex/app-server/) |
| 未来的 Slack Source | Events API 的 `event_id` 标记投递事件；消息另存 `team/channel/ts`，回复另存 `thread_ts`。历史与 thread 回复分别分页；重装或 scope 变化重做覆盖。 | 与飞书返回同一 Batch 和 Envelope；串联两边同一故障用显式 evidence 关系。跨平台转发没有原生 ID 对应时分别保留两条事件。[Events API](https://docs.slack.dev/apis/events-api/) · [消息和 thread](https://docs.slack.dev/messaging/retrieving-messages/) · [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/) |

**Query 如何核验。** 按实体、字段、principal、投影与 SoR revision 折叠。先比较该 SoR 定义的 revision（如有）和 source_updated_at；同一对象出现并发、跨权限或无法排序的冲突时保留两条证据并定向复查。两个并发 get 缺少业务版本时，串行刷新或标冲突；晚到的旧快照不能让已合入的 MR 回到 open。peer 的 `observed_at` 原样保存；接收者限制 TTL 上界，时钟漂移过大的报告只作线索。

**何时允许陈述。** 成功 get 或覆盖该字段的 list 才更新 `last_confirmed_at`。Fresh 时给出值与核验时间；在 SWR 窗口注明“截至…”并后台复核；过期先重查，失败时在 SIE 窗口注明旧值、时间和失败，之后只报未知。resync、本地折叠、bot 卡片、peer 重发均不能替权威 Observation 续期。Hot 的分钟至小时 TTL 与 Warm/Cold 留存时间分别配置。[记忆架构 §4–5](./memory-architecture.md) · [HTTP freshness](https://www.rfc-editor.org/rfc/rfc9111#section-4.2) · [SWR/SIE](https://www.rfc-editor.org/rfc/rfc5861)

## 5. 六个可核对的 JSON 示例

以下均为本机归一化后的对象。示例只保留会被消费的字段；没有展示任何真实人员、日志、审批内容或 credential。peer 发言通过飞书送达，因此第三例的地址仍是飞书群。将来经独立的 peer Source 送达时，只换载体适配和寻址。

### 5.1 人在飞书群里点名后端

```json
{
  "protocol":"1.0","id":"ev:human:1","type":"message.created",
  "address":{"source":"fs:back","conversation":"oc_demo","thread":"omt_demo"},
  "actor":{"participant":"person:front","kind":"human"},"to":["person:back"],
  "occurred_at":"2026-12-03T01:00:00Z","recorded_at":"2026-12-03T01:00:01Z",
  "parts":[{"type":"text","text":"@小林 请看一下 BOE 的 /x，我让前端助手贴观测。"}],
  "native":{"tenant_key":"tenant_demo","event_id":"delivery_01","chat_id":"oc_demo",
            "message_id":"om_h1","thread_id":"omt_demo","sender_type":"user"}
}
```

`to` 应当从结构化 mention 加已验证的 participant 映射得到；示例中的 `@小林` 仅为显示。飞书入站给出 sender、chat_id、message_id，可选 thread_id、root_id、parent_id；adapter 将原生毫秒时间换成 UTC，另记本机写入时间。[飞书消息事件字段](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)

### 5.2 审批 bot 的卡片

```json
{
  "protocol":"1.0","id":"ev:approval:1","type":"message.created",
  "address":{"source":"fs:back","conversation":"oc_approval_inbox"},
  "actor":{"participant":"bot:feishu:approval","kind":"bot"},"to":["person:back"],
  "occurred_at":"2026-12-03T01:00:30Z","recorded_at":"2026-12-03T01:01:00Z",
  "parts":[{"type":"text","text":"审批提醒：示例环境变更"},
           {"type":"entity_hint","entity":"approval:tenant_demo:A9","label":"查看实例"}],
  "native":{"message_id":"om_card1","msg_type":"interactive","ingress":"owner_history"}
}
```

此例假设 owner 用有权读取该对话的 user 身份从历史获得卡片；不能据此推断个人 bot 能订阅 owner 与另一个 bot 的私聊。只从已验证模板或允许的链接识别实例 ID；若卡片只含文案，保留原消息、触发“我的待审批”list，不凭标题猜 task。确认实例 A9 的任务 T3 正轮到我后才立 `i_owe`。[飞书历史接口与身份范围](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) · [lark-cli 审批处理链](https://github.com/larksuite/cli/blob/main/skills/lark-approval/SKILL.md)

### 5.3 前端 peer 在同一群报告 Observation

```json
{
  "protocol":"1.0","id":"ev:front:2","type":"message.created",
  "address":{"source":"fs:back","conversation":"oc_demo","thread":"omt_demo"},
  "actor":{"participant":"agent:front","kind":"agent","on_behalf_of":"person:front"},
  "to":["agent:back"],"root_id":"ev:human:1","cause_id":"ev:human:1","hop":1,
  "occurred_at":"2026-12-03T01:02:00Z","recorded_at":"2026-12-03T01:02:01Z",
  "parts":[
    {"type":"text","text":"API /x returns 500 on BOE，示例 trace id tr_demo。"},
    {"type":"observation","observation":{
      "id":"obs:front:7","subject":"trace:boe:orders:tr_demo","field":"http.status","value":500,
      "observed_at":"2026-12-03T01:01:00Z","source":"cap:front:boe_response","ttl_s":180,
      "observer":"agent:front"}}
  ],
  "native":{"message_id":"om_peer2","chat_id":"oc_demo","sender_type":"bot"}
}
```

只有校验配对身份、源消息、thread 与受众后才识别结构化 part；签名或绑定缺失时保留普通 bot 文本。入库 provenance 是 `reported`，证据链接到 `ev:front:2`。一段普通文字里写着“我是后端 chief”没有这种效果。群内展示的是 owner 同意公开的最小摘要，真实 trace ID 是否能发取决于分类和受众。

### 5.4 Codex 在新 conversation 里结束一个 turn

```json
{
  "protocol":"1.0","id":"ev:cdx:turn4:end","type":"turn.completed",
  "address":{"source":"codex:back:local","conversation":"thr_demo"},
  "actor":{"participant":"agent:code:demo","kind":"agent","on_behalf_of":"person:back"},
  "to":["agent:back"],"root_id":"ev:human:1","cause_id":"ev:back:dispatch","request_id":"req:fix:1",
  "occurred_at":"2026-12-03T01:12:00Z","recorded_at":"2026-12-03T01:12:00Z",
  "parts":[{"type":"artifact","ref":"local:patch:P4","media_type":"text/x-diff"}],
  "native":{"method":"turn/completed","threadId":"thr_demo","turnId":"turn4","status":"completed"}
}
```

原生通知的 `params` 内是 `{threadId, turn}`，从 `turn.id/status` 归一化；`P4` 来自本机已收齐的最终输出 item，adapter 建立关联后才添加 artifact part。若只有 completed 通知，则 parts 为空，不能凭空生成 patch。原生通知缺少发生时间时，用接收时刻作为近似值并在 native 标记 time_basis 为 receipt。发生 `interrupted` 或 `failed` 也要保留终态及原因。[TurnCompletedNotification 源类型](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/TurnCompletedNotification.ts) · [turn/item 生命周期](https://developers.openai.com/codex/app-server/)

### 5.5 用我的 bytedcli 查出 MR 状态

```json
{
  "probe_run":"probe:back:21","coverage":"complete",
  "observations":[
    {"id":"obs:back:mr81:state","subject":"mr:codebase:demo/orders!81",
     "field":"state","value":"open","observed_at":"2026-12-03T01:14:00Z",
     "source":"cap:back:codebase","ttl_s":1800,"observer":"agent:back",
     "evidence_ref":"local:probe:21"}
  ]
}
```

示例操作为 `codebase.mr.get@1({repo:"demo/orders",number:81})`。本机 `bytedcli 0.207.0` 的 `codebase mr get --help` 确认 selector、`--repo`、`--json`；上例是自定义 normalizer 的结果，未验证该租户真实 MR 的返回路径。运行时另存实际 owner、repo 标识、CLI 版本、查询状态与输出摘要。成功读取 MR 不能推出其 head 的构建结果。[bytedcli 发行包声明的内部源码库](https://code.byted.org/byteapi/bytedcli)

### 5.6 有风险级别的 approval Act 草案

```json
{
  "operation":"approval.task.approve","version":1,
  "subject":"approval_task:tenant_demo:A9:T3",
  "args":{"instance_code":"A9","task_id":"T3","comment":"同意示例环境变更"},
  "risk":"high","expected":{"task_state":"pending","current_assignee":"person:back"},
  "idempotency_key":"intent:back:A9:T3:1"
}
```

本地核对到 `lark-cli 1.0.100` 将 `approval tasks approve` 标为 high-risk-write，静态 schema 声明 user 身份。另一个公开的原生 `POST /approval/v4/tasks/approve` 在平台总表中列的是 tenant token。不要拿相似的名字互换身份或静默转用大权限 app。先在目标租户核对**对应用户接口**的实际 scope 与返回；首期此例在 prepare 结束，审批流保持 pending，UI 提供“去飞书处理”。[CLI 官方流程](https://github.com/larksuite/cli/blob/main/skills/lark-approval/SKILL.md) · [用户接口 API Explorer](https://open.feishu.cn/api-explorer?from=op_doc_tab&apiName=pass&project=approval&resource=task&version=v4) · [原生总表](https://open.feishu.cn/document/server-docs/approval-v4/approval-overview)

## 6. 群里有八位同事、三个助手时，谁先说话

**听见、被点名、有执行权是三次独立判断。** Slack 的 app_mention 是明确向应用寻址的事件；Teams 可通过 RSC 让应用在指定群/频道读到未 @ 的消息；Matrix 的管理 bot 可在获邀房间按显式命令工作；AutoGen 的 SelectorGroupChat 在一组候选中选择下一位发言者并检查终止条件。A2A 的多个 Task 订阅者接收进度，规范的核心交互双方仍是 client 和 agent。我们借显式寻址、候选筛选和停止条件，在独立笔记本之间不用假定一个共享的 selector。[Slack app_mention](https://docs.slack.dev/reference/events/app_mention/) · [Teams RSC](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-messages-with-rsc) · [Matrix 房间管理](https://matrix.org/docs/communities/moderation/) · [AutoGen SelectorGroupChat](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html) · [A2A §3.5](https://a2a-protocol.org/latest/specification/)

| 群里发生的事 | 本机确定性处理 | 人会看到什么 |
|---|---|---|
| 没有 @ 或 @全体 | 可以纳入本地证据；只为自己的角色发现候选义务 | 群里无自动回复；Ledger 可出现待核验项 |
| @人 | 定向给这个人；其 agent 私下写草稿，默认不冒名回复 | 本人看到“给我的提问”，可亲自答或明确委托 |
| @一个已配对 agent | 仅匹配的 participant 可接收请求，检查 owner 策略、scope 与预算 | 可显示“前端助手，代表小周”；主人确认后在原 thread 回话 |
| 同时 @多个 agent | 已指定主责的只由主责答；独立子问题各自有 request ID；职责不清则停在 owner 私有待分派项 | 不抢答；由人点“指派给小林”固定负责人 |
| 多人想认领同一工作 | 用群内稳定的 work ID，owner 点击后发可见 claim；并发冲突保留两项，进入 contested，冻结对外执行 | 同一 thread 看见认领与冲突，人选负责人后一条决定替代前两项 |
| 交接、暂停、改派 | handoff 指定原持有人、新持有人和 claim revision；接收方明确 accept 后生效。人类负责人可发 override/stop | 显示“等小郑接手”；可接管，旧持有人草稿失效 |

**认领不会给两台离线机器制造一把锁。** 群内约定由发起人或明确指定的值班负责人签发最终 assignment；本机 claim 只是提议。每条控制消息记录 `work_id、revision、previous_decision、actor、target`。同 revision 的两个互斥决定都留在证据中，以待人工消歧。离线时可以并行做私有只读调查；实际写入必须等待唯一有效决定与业务系统自己的前置条件。lease 到期仅使任务重新可被提议，不能触发别人的 Act。

**防循环。** 每个回应引用 root_id、cause_id、request_id。默认 bot 发来的陈述只入证据；需显式点名、受信 peer、允许的 request 类型才进 receive。对每个 `(owner,root,request,target,operation)` 至多一次处理，维护已访问 agent 集与本地可核实的因果记录；同一 request 不因换 carrier ID 再执行。建议初始 hop 上限 2、每次请求最多一次对外结果；只在 owner 新建请求时扩展。普通“谢谢”、代码输出和引用旧消息都不会触发下一轮。收到 stop 立即停本机队列、撤销未发草稿；离线对端下次同步才能看到 stop，界面显示“等待对端确认”。

**被点名也有物理条件。** 飞书现在为“人或其他机器人 @ 当前机器人”列出 `im:message.group_at_msg.include_bot:readonly`；接收群内人和其他机器人的全部消息另需 `im:message.group_msg.include_bot:read`。普通人类 @ 的 scope 不能证明 bot-to-bot 可达。推荐先用定向 @，管理员按实际用途决定是否开全量。公开文档确认平台能力；本租户对两个 app 的 scope 审批、群成员身份及实际投递都待验。[飞书接收消息的权限矩阵](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)

## 7. 跨 owner 请求、凭证与披露

以小周的 agent 请求小林的 agent “查一下 tr_demo，只回 status”为例。**授权对象是执行一项有界查询、以及向指定受众披露指定字段的权利。** 用户允许自己读日志、允许 agent 调用本机 CLI、允许将结果发给群员，分别记账。

### 7.1 授予什么

| 先例 | 原机制 | 在本方案的取舍 |
|---|---|---|
| UCAN | DID principal，签发 delegation，invocation 携带可验证链，能逐步缩小授予范围。 | 借 issuer、audience、操作和 scope 衰减。首期本机在线即可检查授权，无需支持可转授链。[UCAN specification](https://github.com/ucan-wg/spec) |
| Macaroons | 凭证可追加 caveat，用链式 MAC 约束上下文，支持第三方 caveat 与 discharge。 | 借“只能查这个实体、到这个时间、从指定上下文请求”的约束。群消息里不可出现可以复制使用的 bearer secret。[原论文](https://research.google/pubs/macaroons-cookies-with-contextual-caveats-for-decentralized-authorization-in-the-cloud/) |
| Biscuit | 公钥验证 authority block，后续可追加限制；逻辑规则按请求上下文求值，有 revocation ID。 | 多节点离线验权时有价值。首期 verifier 与 owner 在同一台机器，用可撤销行记录和精确字段匹配即可。[架构](https://doc.biscuitsec.org/getting-started/introduction) · [撤销](https://www.biscuitsec.org/docs/guides/revocation/) |
| OAuth Token Exchange | STS 接收 `subject_token`、可选 `actor_token`，可指定 resource/audience/scope；`act` 可保留执行者身份。 | 借“谁被代表，谁在执行”。只有目标系统本身提供受信 STS 才考虑交换。此次未验证飞书或内部 CLI 为本用例提供 token exchange。[RFC 8693 §§1、2、4](https://www.rfc-editor.org/rfc/rfc8693) |

首期选择**owner 本机 grant 表 + 已验证的 peer 通道**。`grant_ref` 是引用，群成员抄到它不能行权。先由 owner 将一个经过验证的飞书机器人身份绑定到指定 agent、owner、tenant 与允许房间，入站只接受该 Source 认证过的原消息。经过人类转发、复制或其他 bridge 的文本丢失原发件身份，退化为信号。跨载体的可独立验证签名留到二期；未配对 peer 只能提交候选请求。未来可对标准化载荷及受众做签名；HTTP 签名若采用，应覆盖目标、请求内容摘要、过期和防重放字段。[RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) · [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)

一个只能用一次的 grant 存在小林电脑上。以下 `audience` 是整个群话题，owner 确认披露时必须看到这个范围。

```json
{
  "id":"grant:back:14","issuer_owner":"person:back","executor_agent":"agent:back",
  "authenticated_peer":"agent:front","operation":"logs.trace.get","version":1,
  "subjects":["trace:boe:orders:tr_demo"],
  "allowed_args":{"env":"boe","service":"orders","trace":"tr_demo"},
  "fields":["http.status"],"audience":{"source":"fs:back","conversation":"oc_demo","thread":"omt_demo"},
  "purpose":"定位本次 /x 联调故障","expires_at":"2026-12-03T01:30:00Z","max_uses":1,"delegable":false
}
```

同一请求封装在 §3.2 的 request part 中，接收者看到以下结构。这里的 reply_address 已从配对的群地址转换到小林的本地安装；对端不能选择小林电脑里的其他连接。

```json
{
  "id":"req:trace:14","target_agent":"agent:back","operation":"logs.trace.get","version":1,
  "subject":"trace:boe:orders:tr_demo","args":{"env":"boe","service":"orders","trace":"tr_demo"},
  "intent":"query","purpose":"定位本次 /x 联调故障","return_fields":["http.status"],
  "reply_address":{"source":"fs:back","conversation":"oc_demo","thread":"omt_demo"},
  "expires_at":"2026-12-03T01:25:00Z","grant_ref":"grant:back:14"
}
```

### 7.2 从入站请求到对外回执

1. **绑定。** 从原生 sender、tenant、chat 和本机配对记录还原 peer。解包前检查大小、消息类型、收件人、有效期；由 adapter 映射到本机地址。peer 声称 `on_behalf_of` 或引用别人的 grant 都不能改变已验证主体。
2. **落账。** 同一 `(authenticated_peer,request_id)` 与规范化内容摘要建唯一记录；同键异参为 CONFLICT。请求我做事形成私有 `i_owe / 待决定是否接受`，来源是对方的请求，未承诺执行；接受后为“已承诺”。发送方可自己建立 `waiting_on`。双方 ledger ID 与条目内容互不公布。垃圾、失效、重放只记本地接入审计。
3. **验权。** 查本机 grant 与当前 owner policy 的交集。逐项匹配 executor、peer、operation/version、subject、完整参数、返回字段、purpose、受众、时间、配额。purpose 仅约束此次声明与使用上下文，无法证明收件人未来用途。失配则生成私有“授权一次 / 拒绝”决策；只向 peer 披露获准的状态。
4. **执行。** 与幂等请求行同一事务预占一次额度。运行已注册 Query，credential 由小林设备解析，固定实际身份，禁止自动退回 app/其他用户。成功保存 probe_run 与 Observation；崩溃后先恢复既有请求，避免重复占额。Act 始终进入 owner 决策草稿；群中任何人的“同意”都不能冒充本机 owner 决定。
5. **披露。** 默认可见集合为空：没有 ledger 枚举、Observation 搜索、原始日志、token、prompt 或其他人请求的 status。仅返回这个请求许可的、通过分类检查的字段，按实际房间成员范围评估。发送前复核 grant 撤销、群可见范围与 owner 确认；成员范围不明或扩大时扣留草稿。批准查询仍可选择不发结果。
6. **审计与撤销。** owner 本机记录 request/actor/owner/grant、operation、对象与参数摘要、允许字段、策略版本、decider、probe_run/receipt、披露目的地和 native message ID。撤权立即阻止新查询和未发送回执；在途查询结果仅本地保留。日志按级别保留，已发给群的内容无法靠撤销 grant 收回。失败给 peer 通用状态，owner 可查看本机明确原因。

### 7.3 L4 边界及真实 token 的能力

飞书开放平台区分 app 与 user 身份、API scope 和字段权限。以 user 身份调用仍受获批 scope 与用户自己能访问的数据限制。例如读取群历史的 user 路径还要求相应的群消息权限。BytePlus 的 AgentSentry 文档给出企业自定义分类标签及 L4-Restricted 的示例，并要求使用企业实际标签。**未从一手材料验证 ByteDance 当前租户的 L4 定义、模型处理许可、缓存与再披露规则。** 该产品文档不能充当当前租户政策。[飞书 API 权限](https://open.feishu.cn/document/server-docs/application-scope/introduction) · [群历史身份与 scope](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) · [BytePlus 分类策略配置](https://docs.byteplus.com/en/docs/agentsentry/Add_a_sensitive_information_protection_policy)

首期保守默认值：L4 或分类未知时，仅在企业策略允许的本机路径处理；没有处理许可时连原文入库、外部模型推理也停止，仅留获准保存的最小元数据。对已获本地处理许可的敏感数据，先在保存前执行字段最小化，按本机批准的保留期清除 raw 和衍生副本。禁止借摘要、artifact、trace link、hash、标题或“查询成功”侧信道向 peer、群、relay 或 code agent 转移受限信息。接收者碰巧也在原群不能证明其有日志权限。个人 user token、bytedcli 会话、app secret 留在各自 owner 的本机，子进程只获取该操作必需的凭证；团队 agent 与 code agent 均无权继承这些凭证。

## 8. 身份、席位和“代表谁”

Person 是 owner 本地稳定的 ID；两个 owner 的 Person 表彼此独立。网络 participant 可以是人、应用 bot、长期 personal agent 或一次派出的 code agent。对话中的 `actor.participant` 固定为真正发言者，`on_behalf_of` 仅记录经验证的代表关系。调用链还保留 requestor 和 executor：小周的 chief 请求、小林的 chief 执行、小林的用户凭证读出了一条状态，审计中三个角色缺一不可。

| 输入标识 | 匹配键与证据 | 边界 |
|---|---|---|
| Feishu open_id / union_id / user_id | open_id 受 app 约束；union_id 可关联同开发组织的多个应用；user_id 代表租户内成员。按 ID 类型、app/developer、tenant 记录 alias，来自获权目录查询或 owner 配对。 | 不跨 app 比较裸 open_id，不假设所有应用都能得到 user_id；换租户重新验。 [飞书官方 ID 选择指南](https://open.feishu.cn/document/home/user-identity-introduction/user-id.md) |
| Slack user | 以 workspace/team 与 user ID 限定来源，有经过验证的 enterprise_user 关系时另建 alias；Slack Connect 的外部用户保留其所属组织信息。 | 显示名、email 可能缺失或变化；不能从同名直接归并。[Slack user object](https://docs.slack.dev/reference/objects/user-object/) |
| email / 姓名 | 本地候选索引；同一已认证的企业目录记录或 owner 明确确认，才能把两个地址连到同一 Person。 | 别名冲突时先保留两个 participant，授权仍各自独立。改邮箱、离职或账号重用要结束绑定有效期。 |
| personal/team/code agent ID | peer 配对记录存稳定 agent ID、owner、原生 sender 的限定域、授权房间与有效期。代码 agent 的本地 ID 绑定到 runtime、thread 和委托。 | “代表小周”不能折叠成“小周本人”。群昵称、bot 文案、Card 自报 owner 只供显示；换 app 或轮换 key 需重绑。 |

**两人如何配对。** 小林在本机生成一次性 challenge，绑定预期的小周账号、试点群、新 agent ID 与过期时间。小周从其已核实的人类账号确认“我授权这个 bot 代表我参与此群”，再由她的 app bot 在同一话题回显 challenge；小林核对两个不同的原生 sender 后，在本机确认绑定。challenge 用毕即废，只能证明当时的人与 bot 对这次配对均有控制，之后仍需按操作授权。只有转发截图、同名昵称或少了其中一个 sender 时，显示“未配对”。

**跨网络翻译地址。** 在本机注册 `fs:back` 和对端的 `fs:front` 都可能指同一 Feishu 网络。配对时双方各自保存“这个群在该安装中对应哪个原生容器”的受验证映射，跨机使用约定的配对会话引用，本机 adapter 解析为 Address。只有双方都确认指向同一群/话题才接受结构化请求；不能仅比较 conversation 字符串或群名。在一个群中加入 Slack bridge 或改为 DM 会改变受众，原 grant 自动失配。

**身份关系也有时间。** 建议本机保存 `alias → participant → person/agent` 的 evidence、verified_at、valid_from/to、确认者与撤销原因。纠错从指定时间起重建当前视图；旧事件保留当时的外部 sender 与当时判断，支持撤销误合并。跨 owner 交换各自可验证的邀请关系，无需同步整本通讯录。

## 9. 两台受管笔记本之间如何送达

**首期用飞书群话题作可见载体，每个试点 owner 使用可区分的、经许可的应用机器人。** 两台设备各自建立出站长连接接收入站事件，发送时分别以自己的 bot 身份调用消息 API。此架构没有本项目的中心服务，投递和群历史仍依赖既有的飞书服务。在群内给人显示短句及必要引用；允许结构化交换时才带经分类的协议载荷。需要隐藏于群成员的内容必须另选双方均被授权的地址。[飞书长连接](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md) · [发送身份与消息类型](https://open.feishu.cn/document/server-docs/im-v1/message/create.md)

| 路径 | 需要的条件 | 失败时产品还能做什么 |
|---|---|---|
| 飞书 bot 长连接 + IM API | 出站可达、应用 bot 获准进群、接收所需 mention scope、可发送、双方完成身份绑定。官方写明同一应用多客户端长连接是集群模式，只随机投给其中一个客户端。 | 不能把一个 app secret 分给八台机器当广播总线。无独立 bot 时，owner 可用获权用户历史作只读输入或亲自转发引用；UI 如实显示“人类提交，peer 身份未验证”。[长连接交付语义](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md) · [飞书接收权限](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) |
| 双机直连 HTTP/WebSocket | 至少有一端可被路由到、双方均在线、能验证对端身份；需要公司网络准入与端点生命周期。本研究没有在企业网络实测这些条件。 | 可在获准且可达的实验环境测试私有 Source；首期不扫描同事设备，也不以“连上 VPN”推断可达。离线请求留本机待送。 |
| 双端出站连接专用 relay | 需要既有或新运营的中继、寻址、去重、排队、保留期及端到端身份；密文仍会暴露通信时间、大小和路由信息。 | 暂缓。若未来确需异步私有委托，再评估获准 carrier 和加密封套；本期没有部署共享邮箱服务。 |
| 本机 chief ↔ Codex | owner 选择受许可的 runtime、模型和工作区，启动本机 app-server，使用 stdio，与跨 owner 传输解耦。 | runtime 不可用就保留派单草稿；未确认模型数据边界时仅传经许可的最少上下文。[Codex app-server transports](https://developers.openai.com/codex/app-server/) |

**后来增加 peer Source 时。** 给配对双方一个私有 conversation，由这个 Source 提供 members、resolve、sync、history 和 send。它保存自己的投递 ID 和 cursor；请求仍使用相同的 PeerRequest 与目标 Agent.receive。若同一请求先由飞书送达、后从专用网络重发，查原 request 处理记录；改变回复地址则重新做披露授权。

**接入前的两台机器试验。** 在获准测试群，由 A、B 两个 owner 手动完成四次动作：人 @B、A bot @B bot、A bot 向群发一条未点名消息、B 离线后再上线。逐项对照 B 是否应收到、实际 sender、消息 ID、可恢复的范围与群员看到的文本；只申请 mention 权限时，第三项应该不会作为“点名请求”触发。用户历史回读用另一项获准的身份测试。不能回补时显示 coverage gap；不能验证 peer 时仍可做私人调查和草拟回复。

## 10. 完整走一遍：前后端 BOE 联调

假设试点群有八位人类成员，包括前端小周、后端小林；各自的应用 bot 已由人加入并完成绑定。以下顺序是预期行为和验收脚本。例中时间为台北时间，09:00 对应上面 JSON 的 01:00Z。假定这组**虚构**诊断字段获准在该群披露。

| 时间与动作 | 能执行什么、用谁的身份 | 小林在产品中看到的证据 |
|---|---|---|
| 09:00，小周 @小林请查 BOE /x | Feishu Source 接收 `om_h1`。小林的 chief 只能为小林整理来件 | 群话题原文与发言人；尚无权威故障状态 |
| 09:01，小周的 chief 查她已有的前端请求记录 | 用小周自己的只读 Capability，从这次请求取得 env、path、HTTP 500、trace 与时间，无需重新执行可能产生写入的 API | 该 Observation 先留在小周电脑；小林还看不到 |
| 09:02，小周确认共享，小周的 agent 在同一群 @小林的 agent | A bot 发示例 5.3；外层为飞书消息，内含经允许的 Observation。B 按 sender 配对、去重。其他 agent 没有被点名 | `ev:front:2 → obs:front:7`，标签“前端报告，09:01”；没有群体自动回复 |
| 09:03，小林认领联调 | 小林明确接受；其 chief 本地建 `O17 / i_owe`，SoR 为群里的承诺，证据锚在认领与原提问。若已有 Oncall 工单则建立关联并按权威 assignee 判断责任 | “小林答复小周：查明并修复 /x”；无约定 SLA 就显示“未约定”，以后读到工单 SLA 才加 |
| 09:04，小林的 chief 查同一 trace | 只用小林本机 bytedcli 的 user profile，固定 BOE、service、trace 和时间窗，获准时自动查日志。结果挂 `probe:back:14 → obs:back:14`，失败也保留 probe_run | “小林侧日志验证 09:04，tr_demo 返回 500”；超时则只显示前端报告，禁止向对方索要 token |
| 09:06，小林点击“交给代码助手起草修复” | 显示将交付的最小上下文、代码库、模型与 read-only 范围。owner 确认后 open 新 conversation `thr_demo`，再 turn/start；code agent 不获得 bytedcli/飞书凭证。若策略不允许该模型处理代码，仅保留草稿 | O17 显示子会话、简报、运行中的 turn；小林可 steer 或 interrupt，其他群员看不到本地 thread |
| 09:12，code agent 提交分析和候选 patch | 受限 runtime 读取经许可文件，输出 diff 文本；本项目保存本地草稿 P4。没有写工作树、push、开 MR 或发布。若用户另行手工应用修复并创建 MR，则用稳定 ID 建关联 | `O17 → req:fix:1 → thr_demo/turn4 → P4`；显示“候选修复已附，待验证” |
| 09:14，发现 MR !81；稍后查构建 | 小林的 Codebase Query 核验 MR 和 head；SCM Query 仅认同一 revision 对应的 build/run。登录不同或构建来自另一个 head 时不标通过 | 示例 5.5 只能显示 open；若确认合入与 build 成功，分别显示两条 Observation 及时间 |
| 部署后复核并答复 | 权威部署查询或人工提供可复核的部署记录，把 revision 与 BOE 对齐；用获准的只读记录核验**部署后新的 /x 请求**。旧 trace 的 500 永远保留。小林检查回复受众并点发送 | O17 附 deployment、post-deploy Observation 和回群回执；满足“已修复并答复”的条件才关闭，否则显示具体等待项 |

如 09:04 由小周正式发起跨 owner Query，B 用 §7 的 grant 处理，只向她披露获准的 `http.status`。若小林因自己认领而主动查询，则不需要小周的 grant；对外回复仍受小林的披露策略约束。这两条路径在审计中可区分。

最终 O17 的可读投影示意如下。这里截止在 09:14，避免把尚未发生的部署算作完成。

```json
{
  "id":"O17","direction":"i_owe","owner":"person:back","counterparty":"person:front",
  "system_of_record":{"kind":"chat_commitment","conversation":"oc_demo","message":"om_claim"},
  "subject":"incident:boe:orders:x:demo","status":"open","verified_at":"2026-12-03T01:14:00Z",
  "verified_state":{"trace_status":500,"candidate_patch":"P4","mr_state":"open"},
  "due_at":null,"due_basis":"unknown",
  "evidence":[
    {"rel":"promised_in","ref":"om_claim"},{"rel":"reported_by_peer","ref":"obs:front:7"},
    {"rel":"verified_trace","ref":"obs:back:14"},{"rel":"drafted_in","ref":"thr_demo/turn4"},
    {"rel":"suggested_fix","ref":"P4"},{"rel":"verified_mr","ref":"obs:back:mr81:state"}
  ]
}
```

`verified_at` 是投影内最近一次核验，呈现具体字段仍须沿 evidence 找各自的 observed_at 和 TTL。若承诺只是“给出诊断”，其完成条件只需交付诊断；示例 O17 的承诺包含修复和答复，因此 MR open 时不能关闭。去重采用稳定承诺锚点或同一 SoR 任务主键；不按“/x”合并两次不同事故。

## 11. 首期交付边界与验收

**实施顺序。** 先用一台设备证明“消息 → 定向 Query → Ledger”，再用同一 Ledger 连接 Codex 草稿，最后用两台设备验证同一飞书话题里的身份、收发和披露。每项 Capability 都提供发现路径 list 和按稳定键复核的 get；暂缺 list 的能力公开降级为“已知 ID 才能查”，不得宣传完整待办覆盖。

| 首期接口 | 给用户的最小结果 | 实现与证据边界 |
|---|---|---|
| Feishu IM Source | 看见人、bot、群、话题和定向请求；可打开原消息、人工发送草稿 | 原生事件 + 固定范围的获权历史补读；每安装独立 checkpoint；先验 bot-to-bot mention，再考虑全群。 [事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) · [历史](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) |
| Codex Source | 建立子会话、看 turn、补充输入、打断、把最终草稿附回原义务 | 本机 codex-cli 0.172.0 的 help 列出 stdio 与 schema 生成；锁定 binary，核对其生成类型。禁用有写权限的工具、网络操作和继承的 MCP/凭证；只读文件系统本身不足以阻止外部工具写入。首期认证试验只委托输出文本。[官方指南与方法](https://developers.openai.com/codex/app-server/) |
| Approval | 发现待我办理，区分 configured approver、当前 assignee 与当前用户可做的动作；任务和实例状态分列 | 本机 user schema：tasks query、instances get、tasks approve；先在租户以 owner 身份验证前两项的 scope 和返回。平台总表与 CLI 用户接口需逐一对应；已有用户在上游 issue 报告 scope 不一致，本租户结果未知。对应操作不可用就提示缺口。[CLI 官方文档](https://github.com/larksuite/cli/blob/main/skills/lark-approval/SKILL.md) · [平台总表](https://open.feishu.cn/document/server-docs/approval-v4/approval-overview) · [上游问题记录](https://github.com/larksuite/cli/issues/780) |
| Security Center | 以风险 ID 查 owner、阶段、严重度、SLA；按 owner/project 列出开放风险 | 本机发行包确有 security-fde/Orbit risk list/get；**未验证**产品所指 Security Center 与此 SoR 相同。首期交付契约及 adapter 接入位，拿真实风险深链、账号和 scope 确认后才启用。SOC 的通知同样只触发查询。[bytedcli 内部源码入口](https://code.byted.org/byteapi/bytedcli) |
| ByteOncall | 发现分给我的工单，查真实 assignee、当前阶段、等级、已给出的 SLA | bytedcli 发行说明列出 `oncall flow list/get/timeline`，另有 lark-oncall 与 nextoncall。先用试点工单和详情页确认目标业务租户与 flow ID；用户没权限或不存在 SLA 字段时保留未知。[bytedcli 内部源码入口](https://code.byted.org/byteapi/bytedcli) |
| Codebase MR | 查待我 review、我的 MR，以及固定 MR 的 state、reviewer、head | 本机 help 支持 `codebase mr list --reviewer`、`--attention @me` 与 `mr get -R <repo> <number>`。`attention` 与“轮到我审”分开验；list 命中后查详情和 revision。对同一 MR 的后续实质变更按 fingerprint 重开。[bytedcli 内部源码入口](https://code.byted.org/byteapi/bytedcli) |
| SCM build | 在特定 repo/version/run 查结果，并证明与待修复 head 对应 | 本机有 `scm repo version list/get`、`scm repo build-log`；`scm repo build` 会启动构建，排除在 Query 注册表之外。先验证 version 与重跑 record 的关系，能定位 run 才缓存终态。[bytedcli 内部源码入口](https://code.byted.org/byteapi/bytedcli) |
| BOE 日志 | 按本次 trace、服务和短时间窗取状态，支持 §10 的关键交叉核验 | 本机 `log get-logid-log --help` 有 logid、PSM、时间窗及输出模式。试点需证明 trace 可映射为 logid、命中正确环境与状态字段；限制输出量和落盘位置。遇到不可读时不扩大搜索到其他环境。[bytedcli 内部源码入口](https://code.byted.org/byteapi/bytedcli) |

**证据层次。** 内部 bytedcli 的链接指向本机发行包声明的源码仓库。此处可复核的是 0.207.0 的命令面及随包说明；没有以试点 owner 对这些实体做在线验证。[Codebase 随包说明](/Users/bytedance/.nvm/versions/node/v24.15.0/lib/node_modules/@bytedance-dev/bytedcli/skills/bytedance-codebase/SKILL.md) · [SCM](/Users/bytedance/.nvm/versions/node/v24.15.0/lib/node_modules/@bytedance-dev/bytedcli/skills/bytedance-scm/SKILL.md) · [Oncall](/Users/bytedance/.nvm/versions/node/v24.15.0/lib/node_modules/@bytedance-dev/bytedcli/skills/bytedance-oncall/SKILL.md) · [Security FDE](/Users/bytedance/.nvm/versions/node/v24.15.0/lib/node_modules/@bytedance-dev/bytedcli/skills/bytedance-security-fde/SKILL.md) · [Log](/Users/bytedance/.nvm/versions/node/v24.15.0/lib/node_modules/@bytedance-dev/bytedcli/skills/bytedance-log/SKILL.md)

**待后续。** Slack 的 Source adapter 可用同一组契约样例先跑兼容测试，之后再接真实 workspace。Calendar、git 查询可按实体需要加 Capability。独立 peer HTTP/relay、完整 A2A 兼容、可转授 token、自动群回复、自动写工作树、push、审批和部署均延后。有权限的 read-only probe、草拟与本地证据挂接在首期即可自动进行。

### 验收时观察哪些结果

| 试验 | 可判定的通过条件 |
|---|---|
| 两条推送 + 一次历史补读都指向同一 `message_id`；其后编辑、撤回 | 一条创建、两条变更，共一个义务；撤回按数据政策移除可见原文，证据链能解释变更。 |
| 在写入批次、ACK、推进消费位点处分别模拟中断 | 重启后同一批重读不重复立项；能补的区间完整合并，不能补的区间在 UI 可见。 |
| Bot 卡片说“待审批”，权威任务已经由别人处理 | 只留下信号和该 task 的真实 assignee/state；没有我的待审批，也没有 approve 调用。 |
| 同一实体连查两次值相同，第三次超时 | 前两次有独立 probe_run，权威字段正文可复用，超时不续 TTL；as-of 重放重现当时所知。 |
| 八人三 bot 群，一次 @人、一次 @agent、一次双方同时 claim | @人仅进私人草稿；@agent 最多一个有效处理者；竞争 claim 等人裁决，零自主发送。 |
| 群成员复制别人的 grant ID、转发 peer 正文、或修改收件地址 | 三者均不能执行；不会给试探者暴露实体是否存在。原请求重放只读原回执，扣额一次。 |
| A 获权，B 无权；同 trace ID，两个 owner 各查一次 | A 的 reported 证据不能刷新 B 的权威状态，B 的失败可见，双方无 credential 交换。 |
| 只有模型“已修好”，或成功构建属于旧 commit | O17 持续 open，UI 说清待核验的 head/部署/BOE 请求；最终 patch 始终可从原义务定位。 |
| 写意图或 send 回执丢失，用户重开页面 | 同 key 异参被拒；相同意图先查同目标，未知仍为未知。本机审批草稿未触发真实审批。 |
| 用 Slack 形状的群消息和 Codex turn 重跑同一投影 | Ledger 不根据 Source 名称分支；消息幂等、主体/受众、thread 关系与证据可追溯均通过。 |

将这些 fixture 加入现有 as-of gold set，分别统计漏掉的必须办理项、重复出现的已办项、过期事实被当作当前、错误 owner 用权、未经确认的出站消息与业务写入；后两项首期目标为零。首次双机验收需要双方各自的本地读回、群中可见的原消息、同一实体的独立 Query 及审计引用。本研究没有执行这个验收。[既有评估定义](./memory-architecture.md)

## 12. 需要 owner 决定的问题

1. **两个独立应用机器人能获准进入哪个试点群？** 建议选一个真实的八人联调群、两名自愿 owner，先只开 bot-to-bot 定向 @，亲自核对原生 sender 和可回读范围。若应用注册不能获准，先交付单机 ledger 与人工转述。
2. **哪些结果可在这个群披露？** 建议对 env、接口路径、状态码、trace 引用分别决定；初始只放获准的最小字段。L4、未知分类和 raw log 默认扣留，由公司实际策略决定能否处理及可用模型。
3. **什么叫“这件事办完了”？** 建议按承诺确定谓词。“给出修复建议”可由交付草稿完成；“修好 BOE 并答复前端”要求相同 revision 的部署、新请求结果及发言回执。无明确 SLA 就显示“未约定”。
4. **谁有权裁决两人同时接手？** 建议由原请求者或群内明确指定的负责人裁决；认领是提议。超时仅提示，静默不视为同意。
5. **能否给特定 peer 常设查询权限？** 建议首期按对象一次授权，绑定 peer、参数、输出字段、受众和短有效期；准许查询与准许发送仍独立。试点统计高频重复授权后再决定是否扩展。
6. **Security Center、ByteOncall 与 SCM 分别以哪条真实记录验收？** 建议每种给一条 owner 有权看的固定深链和一条不可见对照；核对 SoR、稳定主键、当前状态及分页范围，再决定 list/get 能否标为可用。
7. **何时值得实现独立 peer Source？** 建议先记下飞书载体确实无法满足的请求数、隐私边界、离线恢复缺口。出现获准的私有双向委托且现有载体无法可靠交付时，再选择直连或 relay；团队 Agent 仍按同一 participant/owner/grant 契约接入。
