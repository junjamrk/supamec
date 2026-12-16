# 工作关系即事件流：统一输入输出流协议与无中心团队涌现设计

- **研究日期**：2026-12-03
- **定位**：基于“单一输入协议 = 工作关系（Work Relationship）、双 Agent 相连即成团队、无 Team 实体/Owner/Server、Capability 留作本地私有工具”的修正模型，对工作假说 H1–H5 做对抗性压测，并给出可落地的 `supamec-stream/1.0` 事件信封、流语义、双旋钮挂载代数与 SQLite 增量 Schema。
- **核验声明**：所有外部协议先例均已对照官方一手规范核实并附 URL；涉及字节内部租户运维策略或未实测跨网拓扑处显式标 **[UNVERIFIED]**；本报告内设计推演标 **[inference]**。

---

## 1. 先例评估与工作假说 H1–H5 压测裁决

### 1.1 九类先例协议对照表（什么能映射、什么会崩、什么直接照抄）

| 先例协议 | 映射到本模型的核心机制 | 照搬会崩的致命缺陷（What Breaks） | 原样照抄的部分（Steal Verbatim） | 一手规范来源 |
|---|---|---|---|---|
| **Secure Scuttlebutt (SSB)** | 单身份追加写签名日志（`author, sequence, previous, signature`）；建立关注（follow）即双向复制日志；EBT 用状态向量同步增量 | **单全局 Outbox 隐私灾难**：每个身份只有一条哈希链，所有关注者被迫同步整条日志（即便加密 `box2` 也泄露全部通信频次与元数据），且一旦分叉或需撤回 L4 敏感内容整条链永久作废 | “关系 = 持续增量同步对方事件流”的心智；仅对**单段点对点 `agent-link` 视图**维护单调序号与 Ed25519 签名 | [SSB Protocol Guide](https://ssbc.github.io/scuttlebutt-protocol-guide/) · [EBT Spec](https://ssbc.github.io/epidemic-broadcast-trees/) |
| **Nostr (NIP-01 / NIP-10 / NIP-29)** | 扁平自签名 `Event`；`REQ/EVENT/EOSE/OK` 极简流订阅；NIP-29 证明“群组 = Relay 定序并校验成员的共享流” | 公网 Relay 默认全公开且无投递保证；时间戳 `created_at` 由客户端自填可伪造，跨作者无因果保证 | **NIP-01 三类生命周期分档**（Regular 持久追加、Ephemeral `20000` 仅实时不落盘、Addressable `30000` 按 `(author, kind, d-tag)` 覆盖最新状态）与 **NIP-10 `root/reply` 标记** | [Nostr NIPs (01/10/29)](https://github.com/nostr-protocol/nips) |
| **AT Protocol** | `subscribeRepos`（firehose）单调整数 `seq` 游标续传；Repo MST commit `rev`（TID）单写者状态版本 | 全网公开单仓库模型，不适合企业内部按会话隔离受众的私密协作 | **`OutdatedCursor` 与 `FutureCursor` 游标异常契约**：游标落后于保留窗时显式下发 gap 信号并触发快照回补；游标超前时拒绝连接重置水位 | [ATProto Event Stream](https://atproto.com/specs/event-stream) · [Sync Spec](https://atproto.com/specs/sync) |
| **Matrix (DAG, State Res v2, Appservice)** | `/sync` 的 `since ← next_batch`、`limited: true` 断层标记与 `prev_batch` 向旧翻页；区分普通消息与带 `state_key` 的房间状态槽 | **State Resolution v2 过重**：它为解决多联邦 Homeserver 无中心定序产生的 `prev_events` 分叉 DAG 而生（含 auth chain 差分与 mainline 排序）；飞书/Slack 本身已是单中心定序器 | `/sync` 的 **`next_batch + limited + prev_batch` 断线回填三件套**；`txnId` 发送幂等；状态槽 `(type, slot_key)` 必须带发送者写权限校验 | [Matrix Client-Server API](https://spec.matrix.org/latest/client-server-api/) · [Room v2 State Res](https://spec.matrix.org/v1.11/rooms/v2/) · [Appservice API](https://spec.matrix.org/latest/application-service-api/#identity-assertion) |
| **ActivityPub** | 每个 Actor 暴露同构的 `inbox` 与 `outbox`（`OrderedCollection`）；`Follow → Accept/Reject → Undo` 异步关系握手 | 缺乏内置游标流控与端到端载荷签名规范，投递成功不代表业务受理 | **按受众裁剪投递 + 剥离盲抄（`bto/bcc` stripping）**：Outbox 不是裸露的全量表，发往不同关系前必须按目标受众裁剪字段并抹除私密上下文引用 | [W3C ActivityPub §§3–7](https://www.w3.org/TR/activitypub/) |
| **Kafka / Event Sourcing** | 追加写日志为唯一事实源；**仅在单 Partition 内保证严格全序**；消费者自持 `offset`；Log Compaction 保留同 key 最新值 + `null` tombstone 删除 | 强依赖重型中心 Broker，且无会话成员/权限语义 | **单流全序、跨流无全序**铁律；消费者位点与日志本体解耦；Addressable 状态事件采用 **Log Compaction + Tombstone** 折叠；异步请求用 `correlation_id + reply_to` 关联 | [Apache Kafka Docs](https://kafka.apache.org/documentation/) · [Fowler Event Sourcing](https://martinfowler.com/eaaDev/EventSourcing.html) |
| **Local-First / CRDT (Automerge, Keyhive)** | 本地数据库优先可用；离线编辑无需中心锁；Keyhive 用可收敛能力凭证（`concap`）表达去中心授权与撤销 | 字符/JSON 树级 CRDT（Automerge）对“谁认领了工单 / 义务处于哪一态”属于杀鸡用牛刀，且无法替外部业务系统（Codebase/审批）裁决权威状态 | Ink & Switch **Keyhive 的核心洞见**：本地优先系统中访问控制与数据切片绑定，且必须诚实承认“撤销授权只能阻断新事件流出，无法物理擦除对端已收副本” | [Ink & Switch Local-First](https://www.inkandswitch.com/local-first/) · [Keyhive Essay](https://www.inkandswitch.com/keyhive/) · [Automerge](https://automerge.org/) |
| **A2A 1.0** | 将跨 Agent 委托建模为共享 `contextId` 与 `taskId`（`Task.id`）的流式事件序列（`TaskStatusUpdateEvent`、`TaskArtifactUpdateEvent`） | 以 RPC Server/Client 为默认拓扑，缺少人类群聊多方旁观与群内裁决语义 | **把请求/进展/产物拆成共享 `(context_id, correlation_id)` 的关联事件流**，终态不可重启，后续追问在同一 `context_id` 开新 `correlation_id` | [A2A v1.0 Spec](https://a2a-protocol.org/latest/specification/) |
| **CloudEvents 1.0** | 极简跨传输层信封标准：必填仅 `specversion, id, source, type`，选填 `subject, time, dataschema, data` | 无原生会话回复链、无受众边界与签名字段 | **扁平必填头 + 强类型 `data` 分离**原则：路由、去重、游标推进与准入策略只读外层固定元数据头，无需解析各业务 payload | [CloudEvents v1.0 Spec](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md) |

---

### 1.2 工作假说 H1–H5 对抗性压测裁决

#### 假说 1：协议本身即双向可恢复事件流；请求/响应是关联事件而非 RPC
- **裁决**：**MODIFY**（核心“异步关联事件取代阻塞 RPC”成立，但必须拆分 **流拉取（Pull/Subscribe）与幂等提交（Publish/Ack）**，并隔离 **Ephemeral 瞬态帧**）。
- **压测理由**：
  1. **读写不对称性**：在双笔记本经常合盖休眠、处于企业 NAT 后的现实下，把跨 Agent 查询做成带 `correlation_id + expires_at` 的异步事件对，彻底消除了 RPC 超时悬挂（对标 Kafka Request-Reply 与 A2A Task 事件流）。但飞书、Slack 等载体**不会反向带游标来拉我本机的 Outbox**——入站是按 `cursor` 续传的消费流，出站则是带 `idempotency_key` 的主动 `publish() -> CarrierAck`（如同 Matrix 分离 `GET /sync` 与 `PUT /send/{txnId}`，Nostr 分离 `REQ` 与 `EVENT + OK`）。唯有在双机直连 `agent-link` 下，对端才能直接按游标拉取我方为它生成的专属 Outbox 视图。
  2. **瞬态噪音污染持久日志**：Codex 的流式 token delta（`item/agentMessage/delta`）、正在输入提示或“正在查日志”心跳若写入可重放日志，断线重连会重播过期动画并撑爆 SQLite。必须照抄 **Nostr NIP-01 `20000–29999` Ephemeral 分类**，在协议层显式标 `persistence: "ephemeral"`，仅走内存实时分发，不推进持久事件表。

#### 假说 2：Agent 是流转换器，我方输出流满足同一输入协议，因此 Agent↔Agent = Outbox 插进 Inbox
- **裁决**：**MODIFY**（**信封 Schema 同构性完全成立**，但必须拒绝“单一全局 Outbox”，改为 **按受众/关系投影的多路隔离 Outbox 视图**，并将本地 Capability 探测结果显式事件化）。
- **压测理由**：
  1. **单一 Outbox 会重蹈 SSB 覆辙**：若我的 Agent 只有一个统一输出流，一旦 TL 的 Agent 和前端同事的 Agent 都“插上我的 Outbox”，前端就会读到只该给 TL 看的绩效/排期摘要，TL 也会读到其他群的私密上下文。**同构发生在类型层（`OutboxView(rel) ⊆ Stream<StreamEvent>`），而非共享同一个物理队列**：每个对外发出的事件都必须通过针对目标受众（特定 `Relationship` 或特定群 `Stream`）的准出裁剪（对标 ActivityPub 按收件人投递并剥离 `bto/bcc`，以及 Keyhive 按能力切片同步）。
  2. **本地 Capability 副作用必须重化（Reify）入本地流**：纯流转换器要求 `状态 = fold(输入流)`。既然 `bytedcli / lark-cli / git` 是本地私有工具而非外部关系，它们返回的 `Observation` 以及本人在 UI 上的点击，都必须作为 `direction: "local"` 的内部 `StreamEvent` 写入同一本机日志，否则重放日志无法复现当时账本（Fowler 外部查询网关律）。
  3. **防回声放大**：当两个同构流转换器互插（或在同一个群内互相可见）时，`state.published` 与 `observation.reported` 默认**禁止**触发对端新的对外输出事件，且强制检查 `hop <= 2`，防止死循环对聊。

#### 假说 3：两个旋钮直接映射到流上——主动性（`0–4`）管入站准入，准出 Gate（`strict/default/auto/bypass`）管出站过滤（隐私 + 审批）
- **裁决**：**MODIFY**（双旋钮正交解耦非常有价值，但“主动性 ≠ 入站准入”，且“准出必须拆成 **不可绕过的范围/红线裁剪 + 人工放行摩擦档位** 两层”）。
- **压测理由**：
  1. **`主动性 (0–4)` 是“激活与本地算力策略（Activation Policy）”，不是“入站丢包过滤器”**：即便某关系设在 `initiative = 0/1`，消息仍需推进游标（或进入 L0 内存环形缓冲），否则用户随后点名“看下刚才群里吵什么”时将丢失上下文；反过来，当 `initiative = 3/4` 时，本地定时轮询发现 MR 变红或 DDL 临近（**此时入站流上没有任何新消息**）同样会激活探测与草稿！因此 `主动性` 管控的是 Agent 在 `入站事件 ∪ 定时器 ∪ 本地 SoR 变化` 上投入多少本地调查与拟稿动作。
  2. **`准出 Gate` 不能把“隐私边界”和“审批自动化档位”混为一谈**：在本仓既有规范（`docs/digital-twin-v1-blueprint.md` §4.1）中，即使用户开到最高档 `auto` 或 `bypass`，**L4/未知密级扣留、跨会话防泄密、未授权字段剥离、百人大群/`@all`/排期承诺等 4 条硬红线依然绝对禁止自动流出**。因此出站管道必须先过 **Stage 1：权限与红线裁剪器（决定什么内容合法可出）**，再过 **Stage 2：放行门禁 `strict | default | auto (60s 撤回窗) | bypass`（决定合法内容需不需要人点确认）**。

#### 假说 4：共享团队状态（如谁认领了工作 X）无 Owner，各 Agent 从同一全序群聊按载体顺序确定性算出；Phase 1 不需要 CRDT
- **裁决**：**MODIFY**（**Phase 1 确实不需要 CRDT**，但“载体顺序直接等价于一致状态”在飞书/Slack 提及模式与多流团队拓扑下会分叉，需补齐三条收敛前提）。
- **压测理由**：
  1. **为什么不需要 CRDT**：CRDT 解决的是无中心定序器下的多写者细粒度并发编辑。在单个飞书群话题或 Slack 频道内，平台服务端本身就是中心定序器（等价于单 Partition Kafka 或 Nostr NIP-29 群 Relay，甚至比联邦无中心的 Matrix State Res v2 简单得多）。
  2. **前提一：仅靠 `@bot` 推送会导致各 Agent 看到的事件子集不同**！在飞书 `im:message.group_at_msg.include_bot:readonly` 权限下，A 的 bot 发一条未 `@B-bot` 的认领消息，B 的 bot 根本收不到推送！只有当参与协作的 Agent 在折叠话题状态前**先拉取该话题完整消息切片（如 `im +threads-messages-list`）**，或控制消息显式 `@` 相关 Agent 时，`fold(thread_events)` 的输入集才一致。
  3. **前提二：载体时间戳并列与跨流无全序**：飞书消息 `create_time` 为毫秒字符串，同毫秒并发需用 `(create_time_ms, native_message_id)` 字典序做确定性决胜（tie-breaker）；而在场景 5(b)“TL 连接 5 个组员 Agent”中，5 条 1:1 关系流之间**根本不存在共享载体全序**——此时靠的是 **按作者分片的状态槽所有权**（小周的义务状态只有 `agent:xiaozhou` 有权写 `slot_key = "work:xiaozhou:*"` 并递增 `revision`），无需跨流全序也天然无冲突！
  4. **前提三：聊天共识只管“协作槽位（谁接手/谁跟进）”，绝不覆盖业务 SoR 真相**（MR 合没合入、工单关没关仍以权威 `Observation` 为准）。

#### 假说 5：两层抽象——Connector（传输通道）vs Relationship（对手方：人、群、Agent；挂载旋钮/信任/授权）；Agent Link 下 `1 Connector = 1 Relationship`
- **裁决**：**MODIFY**（把“群（Group）”当成与“人/Agent”并列的扁平 `Relationship` 会在群内多角色权限上崩盘；应升级为 **Connector（传输器） / Stream（有序流容器与受众场） / Relationship（跨传输的对手方主体）** 的 `2+1` 结构）。
- **压测理由**：
  1. **群是“坐着多个 Relationship 的公共受众场（Stream）”，不是单一对手方**：在一个 8 人飞书群里，同时坐着我高度信任且开了 `auto` 的前端搭档 Agent、必须 `strict` 严管的老板（见 `USER-GUIDE.md` L62）、以及无信任的外部告警 bot。如果把群本身建模成单一 `Relationship`：入站时分不清是谁在说话；出站时若按搭档的 `1:1` 授权直接往群里回 `trace` 详情，就会向同群无权限成员泄密！拆出 `Stream` 后：入站按 `Relationship(发言人) × Stream(所在群)` 优先级求值，出站隐私取 `Grant(请求方) ∩ Policy(群全体受众)` 的最严交集。
  2. **同一个 `Relationship` 天然横跨多个 `Connector`**：前端小周和她的 Agent 今天在飞书群找我，明天接入 Slack（场景 5c）或未来接通直连 `agent-link` 时，她们依然是**同一个 `Relationship`**，复用同一套公钥、信任与授权，只是多了几条 `actor_alias` 与 `Stream`。而在专用点对点 `agent-link` 通道上，`1 Stream = 1 Relationship` 作为退化特例自然成立（若未来走共享中继 Relay，则是 `1 Relay Connector → N Peer Streams = N Relationships`）。

---

## 2. 统一事件信封（Event Envelope）与流语义规范

### 2.1 TypeScript 信封契约（`supamec-stream/1.0`）

信封借鉴 CloudEvents 1.0 的“薄头 + 强类型 `data`”结构，融入 Nostr NIP-01 的三态持久化语义与 Matrix/Kafka 的单流定序键：

```ts
export type ID = string;
export type UtcInstant = string; // 严格固定宽度 UTC：YYYY-MM-DDTHH:MM:SS.sssZ
export type Classification = "public" | "internal" | "confidential" | "l4" | "unknown";

/** Nostr NIP-01 启发的三态生命周期：追加写事件 | 按槽位覆盖最新态 | 仅实时瞬态不落盘 */
export type Persistence = "regular" | "addressable" | "ephemeral";

export interface StreamRef {
  connector_id: ID;              // 'conn:feishu' | 'conn:slack' | 'conn:agent_link' | 'conn:codex' | 'conn:local'
  stream_id: string;             // 'chat:oc_boe' | 'dm:ou_zhou' | 'pipe:rel_tl' | 'codex:thr_4'
  thread_id?: string;            // 群内话题/子流（如飞书 omt_xxx、Slack thread_ts）；有值时定序与回填以 thread 为单位
}

export interface ActorRef {
  relationship_id: ID;           // 归一到本机 Relationship 主键（如 'rel:self' | 'rel:human:zhou' | 'rel:agent:zhou'）
  kind: "human" | "agent" | "bot" | "system";
  on_behalf_of?: ID;             // 若为已验证的同事 Agent，指向其代表的 human Relationship ID
}

export type Attestation =
  | { mode: "carrier_attested"; carrier: "feishu" | "slack"; native_sender_id: string; native_event_id: string }
  | { mode: "ed25519_signed"; pubkey: string; signer_seq: number; canonical: "jcs-rfc8785"; sig: string; carrier_msg_id?: string }
  | { mode: "local_kernel"; capability_id?: ID };

export interface Correlation {
  root_id?: ID;                  // 跨流/话题最初起源事件 ID
  in_reply_to?: ID;              // 会话内直接父消息 ID（对应 NIP-10 reply）
  cause_id?: ID;                 // 直接触发本次派生的上游事件 ID
  correlation_id?: ID;           // 异步请求↔响应配对键（取代同步 RPC）
  expires_at?: UtcInstant;       // 请求或短期状态的有效截止时间
  hop: number;                   // 自动传播跳数（人类主动发起置 0，Agent 自动响应 +1，硬上限 2）
}

export interface Audience {
  scope: "local_only" | "direct" | "stream";
  targets?: ID[];                // 被显式点名（@）或直发的目标 Relationship ID 列表
  stream_headcount?: number;     // 发送时已知的房间人数（触发 >=100 人大群红线判定）
  external_tenant?: boolean;     // 是否含外部租户成员
  classification: Classification;
}

export type StreamPayload =
  | { kind: "message.posted"; text: string; mentions: ID[]; entity_hints?: { type: string; external_id: string; url?: string }[] }
  | { kind: "message.recalled"; target_event_id: ID }
  | { kind: "bot.notified"; bot_domain: "approval" | "oncall" | "scm" | "security" | "other"; title: string;
      entity_hints: { type: string; external_id: string; url?: string }[]; raw_card_digest?: string }
  | { kind: "observation.reported"; entity_id: ID; entity_type: string; fields: Record<string, unknown>;
      observed_at: UtcInstant; ttl_s: number; source_label: string }
  | { kind: "request.opened"; operation: string; subject_id: ID; args: Record<string, unknown>;
      requested_fields: string[]; purpose: string }
  | { kind: "request.responded"; status: "ok" | "declined" | "forbidden" | "expired" | "error";
      fields?: Record<string, unknown>; observed_at?: UtcInstant; ttl_s?: number; reason?: string }
  | { kind: "coord.claim"; work_key: string; action: "claim" | "assign" | "handoff" | "release";
      holder_id: ID; summary: string }
  | { kind: "state.published"; subject_key: string; title: string;
      state: "pending_me" | "waiting_other" | "snoozed" | "done" | "ignored";
      direction: "i_owe" | "owed_to_me" | "waiting_on"; blocker?: string; due_at?: UtcInstant; verified_at?: UtcInstant }
  | { kind: "turn.completed"; status: "completed" | "interrupted" | "failed"; summary: string;
      worktree_head_sha?: string; tests_passed?: boolean; diff_artifact_ref?: string };

export interface StreamEvent<P extends StreamPayload = StreamPayload> {
  spec: "supamec-stream/1.0";
  id: ID;                        // 本地/签名事件用 ULID；载体事件用确定性键如 'ev:feishu:om_xxx'
  stream: StreamRef;
  seq_key: string;               // 单流全序比较键：如 '1796281200000:om_h1' 或 '000000000042'
  dedupe_key: string;            // 同一 connector 内唯一幂等键
  persistence: Persistence;
  slot_key?: string;             // persistence === 'addressable' 时必填（如 'claim:boe_orders_x'）
  revision?: number;             // addressable 槽位单调修订号（整数 >= 1）
  type: P["kind"];
  actor: ActorRef;
  occurred_at: UtcInstant;
  recorded_at: UtcInstant;
  correlation: Correlation;
  attestation: Attestation;
  audience: Audience;
  data: P;
}
```

---

### 2.2 六个核心场景的规范化 JSON 实例

#### (1) 飞书群内人类同事点名消息（Feishu Human Message）
```json
{
  "spec": "supamec-stream/1.0",
  "id": "ev:feishu:om_h1",
  "stream": { "connector_id": "conn:feishu", "stream_id": "chat:oc_boe_team", "thread_id": "omt_901" },
  "seq_key": "1796259600000:om_h1",
  "dedupe_key": "msg:om_h1",
  "persistence": "regular",
  "type": "message.posted",
  "actor": { "relationship_id": "rel:human:zhou", "kind": "human" },
  "occurred_at": "2026-12-03T01:00:00.000Z",
  "recorded_at": "2026-12-03T01:00:00.420Z",
  "correlation": { "root_id": "ev:feishu:om_h1", "hop": 0 },
  "attestation": { "mode": "carrier_attested", "carrier": "feishu", "native_sender_id": "ou_zhou_u1", "native_event_id": "ev_ws_881" },
  "audience": { "scope": "stream", "targets": ["rel:self"], "stream_headcount": 8, "external_tenant": false, "classification": "internal" },
  "data": {
    "kind": "message.posted",
    "text": "@小林 BOE 环境 /api/orders 报 500，我让我的 agent 把刚才抓到的 trace 发出来。",
    "mentions": ["rel:self"]
  }
}
```

#### (2) 审批机器人通知卡片 / 用户态审批事件（Approval-Bot Card）
```json
{
  "spec": "supamec-stream/1.0",
  "id": "ev:feishu:apv_99201",
  "stream": { "connector_id": "conn:feishu", "stream_id": "event:approval.task.status_changed_v4" },
  "seq_key": "1796259630000:apv_99201",
  "dedupe_key": "apv_ev:99201",
  "persistence": "regular",
  "type": "bot.notified",
  "actor": { "relationship_id": "rel:bot:feishu_approval", "kind": "bot" },
  "occurred_at": "2026-12-03T01:00:30.000Z",
  "recorded_at": "2026-12-03T01:00:30.310Z",
  "correlation": { "hop": 0 },
  "attestation": { "mode": "carrier_attested", "carrier": "feishu", "native_sender_id": "sys:approval_v4", "native_event_id": "99201" },
  "audience": { "scope": "direct", "targets": ["rel:self"], "classification": "internal" },
  "data": {
    "kind": "bot.notified",
    "bot_domain": "approval",
    "title": "待办审批任务状态变更：测试资源延期申请",
    "entity_hints": [
      { "type": "approval_task", "external_id": "A731:T3", "url": "https://applink.feishu.cn/client/mini_program/open?appId=cli_approval&instance_code=A731" }
    ]
  }
}
```

#### (3) 对端同事 Agent 在群话题发布的观测（Peer-Agent Observation）
```json
{
  "spec": "supamec-stream/1.0",
  "id": "01JEB8P9Q2K4X7R1V5M8N3Z0A1",
  "stream": { "connector_id": "conn:feishu", "stream_id": "chat:oc_boe_team", "thread_id": "omt_901" },
  "seq_key": "1796259660000:om_p2",
  "dedupe_key": "msg:om_p2",
  "persistence": "regular",
  "type": "observation.reported",
  "actor": { "relationship_id": "rel:agent:zhou", "kind": "agent", "on_behalf_of": "rel:human:zhou" },
  "occurred_at": "2026-12-03T01:01:00.000Z",
  "recorded_at": "2026-12-03T01:01:00.800Z",
  "correlation": { "root_id": "ev:feishu:om_h1", "in_reply_to": "ev:feishu:om_h1", "cause_id": "ev:feishu:om_h1", "hop": 1 },
  "attestation": {
    "mode": "ed25519_signed",
    "pubkey": "ed25519:MCowBQYDK2VwAyEA8x9DemoFrontKey...",
    "signer_seq": 41,
    "canonical": "jcs-rfc8785",
    "sig": "base64:7pQ9vDemoSig...",
    "carrier_msg_id": "om_p2"
  },
  "audience": { "scope": "stream", "targets": ["rel:agent:self"], "stream_headcount": 8, "external_tenant": false, "classification": "internal" },
  "data": {
    "kind": "observation.reported",
    "entity_id": "trace:boe:orders:20261203090055ABCD",
    "entity_type": "log_trace",
    "fields": { "env": "boe", "route": "/api/orders", "http_status": 500 },
    "observed_at": "2026-12-03T01:00:56.000Z",
    "ttl_s": 300,
    "source_label": "frontend-har-capture"
  }
}
```

#### (4) 异步关联的跨 Agent 请求与响应对（Correlated Peer Request + Response，非 RPC）
```json
[
  {
    "spec": "supamec-stream/1.0",
    "id": "01JEB8Q4M0W9C2T6Y8B1N4V7K2",
    "stream": { "connector_id": "conn:feishu", "stream_id": "chat:oc_boe_team", "thread_id": "omt_901" },
    "seq_key": "1796259690000:om_req3",
    "dedupe_key": "msg:om_req3",
    "persistence": "regular",
    "type": "request.opened",
    "actor": { "relationship_id": "rel:agent:zhou", "kind": "agent", "on_behalf_of": "rel:human:zhou" },
    "occurred_at": "2026-12-03T01:01:30.000Z",
    "recorded_at": "2026-12-03T01:01:30.500Z",
    "correlation": {
      "root_id": "ev:feishu:om_h1",
      "in_reply_to": "01JEB8P9Q2K4X7R1V5M8N3Z0A1",
      "correlation_id": "corr:boe_trace_check_1",
      "expires_at": "2026-12-03T01:30:00.000Z",
      "hop": 1
    },
    "attestation": {
      "mode": "ed25519_signed",
      "pubkey": "ed25519:MCowBQYDK2VwAyEA8x9DemoFrontKey...",
      "signer_seq": 42,
      "canonical": "jcs-rfc8785",
      "sig": "base64:2kL8mDemoSig...",
      "carrier_msg_id": "om_req3"
    },
    "audience": { "scope": "stream", "targets": ["rel:agent:self"], "stream_headcount": 8, "external_tenant": false, "classification": "internal" },
    "data": {
      "kind": "request.opened",
      "operation": "logs.trace.summary",
      "subject_id": "trace:boe:orders:20261203090055ABCD",
      "args": { "vregion": "China-BOE", "psm": "ec.orders.api", "logid": "20261203090055ABCD" },
      "requested_fields": ["upstream_status", "error_code"],
      "purpose": "核对 BOE 500 是否由下游库存超时引起"
    }
  },
  {
    "spec": "supamec-stream/1.0",
    "id": "01JEB8T1Z7H3P5L9D2F4G6J8M0",
    "stream": { "connector_id": "conn:feishu", "stream_id": "chat:oc_boe_team", "thread_id": "omt_901" },
    "seq_key": "1796259840000:om_resp4",
    "dedupe_key": "msg:om_resp4",
    "persistence": "regular",
    "type": "request.responded",
    "actor": { "relationship_id": "rel:agent:self", "kind": "agent", "on_behalf_of": "rel:self" },
    "occurred_at": "2026-12-03T01:04:00.000Z",
    "recorded_at": "2026-12-03T01:04:00.120Z",
    "correlation": {
      "root_id": "ev:feishu:om_h1",
      "in_reply_to": "01JEB8Q4M0W9C2T6Y8B1N4V7K2",
      "cause_id": "01JEB8Q4M0W9C2T6Y8B1N4V7K2",
      "correlation_id": "corr:boe_trace_check_1",
      "hop": 2
    },
    "attestation": {
      "mode": "ed25519_signed",
      "pubkey": "ed25519:MCowBQYDK2VwAyEAz41DemoSelfKey...",
      "signer_seq": 19,
      "canonical": "jcs-rfc8785",
      "sig": "base64:9wX3nDemoSig...",
      "carrier_msg_id": "om_resp4"
    },
    "audience": { "scope": "stream", "targets": ["rel:agent:zhou"], "stream_headcount": 8, "external_tenant": false, "classification": "internal" },
    "data": {
      "kind": "request.responded",
      "status": "ok",
      "fields": { "upstream_status": 504, "error_code": "INVENTORY_RPC_TIMEOUT" },
      "observed_at": "2026-12-03T01:03:42.000Z",
      "ttl_s": 300
    }
  }
]
```

#### (5) 共享群话题内的认领事件（Addressable Claim in a Shared Group）
```json
{
  "spec": "supamec-stream/1.0",
  "id": "01JEB8V0R5A2S8D4F6G7H9J1K3",
  "stream": { "connector_id": "conn:feishu", "stream_id": "chat:oc_boe_team", "thread_id": "omt_901" },
  "seq_key": "1796259860000:om_claim5",
  "dedupe_key": "msg:om_claim5",
  "persistence": "addressable",
  "slot_key": "claim:omt_901",
  "revision": 1,
  "type": "coord.claim",
  "actor": { "relationship_id": "rel:agent:self", "kind": "agent", "on_behalf_of": "rel:self" },
  "occurred_at": "2026-12-03T01:04:20.000Z",
  "recorded_at": "2026-12-03T01:04:20.150Z",
  "correlation": { "root_id": "ev:feishu:om_h1", "in_reply_to": "ev:feishu:om_h1", "hop": 1 },
  "attestation": {
    "mode": "ed25519_signed",
    "pubkey": "ed25519:MCowBQYDK2VwAyEAz41DemoSelfKey...",
    "signer_seq": 20,
    "canonical": "jcs-rfc8785",
    "sig": "base64:4rT6yDemoSig...",
    "carrier_msg_id": "om_claim5"
  },
  "audience": { "scope": "stream", "targets": ["rel:agent:zhou"], "stream_headcount": 8, "external_tenant": false, "classification": "internal" },
  "data": {
    "kind": "coord.claim",
    "work_key": "omt_901",
    "action": "claim",
    "holder_id": "rel:self",
    "summary": "小林接手修复 ec.orders.api 对库存超时的兜底降级，验证后回本话题。"
  }
}
```

#### (6) 我方 Agent 对外发布的义务状态（My Agent's Outbound Published State — 同构输入输出证明）
> 发往已授权对端（例如 TL 的 Agent `rel:agent:tl`）的 `state.published` 事件**完全符合同一 `StreamEvent` 规范**；对端无需任何“团队专用解析器”，直接按普通入站流消费并写入其 `shared_slot` 投影即可：
```json
{
  "spec": "supamec-stream/1.0",
  "id": "01JEB92K8M1N3B5V7C9X2Z4L6Q",
  "stream": { "connector_id": "conn:agent_link", "stream_id": "pipe:self_to_tl" },
  "seq_key": "000000000108",
  "dedupe_key": "sig:ed25519:MCowBQYDK2VwAyEAz41DemoSelfKey...:21",
  "persistence": "addressable",
  "slot_key": "work:xiaolin:boe_orders_500",
  "revision": 3,
  "type": "state.published",
  "actor": { "relationship_id": "rel:agent:self", "kind": "agent", "on_behalf_of": "rel:self" },
  "occurred_at": "2026-12-03T01:15:00.000Z",
  "recorded_at": "2026-12-03T01:15:00.000Z",
  "correlation": { "hop": 1 },
  "attestation": {
    "mode": "ed25519_signed",
    "pubkey": "ed25519:MCowBQYDK2VwAyEAz41DemoSelfKey...",
    "signer_seq": 21,
    "canonical": "jcs-rfc8785",
    "sig": "base64:5mN2bDemoSig..."
  },
  "audience": { "scope": "direct", "targets": ["rel:agent:tl"], "classification": "internal" },
  "data": {
    "kind": "state.published",
    "subject_key": "boe_orders_500",
    "title": "修复 BOE /api/orders 库存超时 500（MR !81）",
    "state": "waiting_other",
    "direction": "i_owe",
    "blocker": "waiting_review:mr:ec/orders!81",
    "due_at": "2026-12-03T06:00:00.000Z",
    "verified_at": "2026-12-03T01:14:30.000Z"
  }
}
```

---

### 2.3 流语义十项契约（Stream Semantics）

1. **身份（Identity）**：四元组分离——`Relationship` 是跨传输稳定的社会/协作主体（人或某人的 Agent）；`Connector` 是本机传输驱动实例；`StreamRef` 是某个 Connector 上的有序消息容器；`ActorRef` 标明真实发言主体及经本机核实的代表关系 `on_behalf_of`（绝不把小周的 Agent 折叠伪装成小周本人）。
2. **顺序（Ordering：单流全序 vs 跨流偏序）**：
   - **单流严格全序**：每个 `StreamRef`（群话题 `thread_id` 或点对点 `stream_id`）内按 `seq_key` 严格全序。原生提供单调序号的通道（如 `agent-link`）用零填充序号；飞书/Slack 等毫秒时间戳通道统一构造 `${occurred_ms_13d}:${native_msg_id}`，同毫秒并列时以服务端 `native_msg_id` 字典序确定性决胜。
   - **跨流无全序**：不同群、不同 1:1 关系、或飞书与 Slack 之间只通过 `correlation.root_id / cause_id` 维护因果偏序（DAG），**严禁依赖本机墙钟跨流强排因果**。
3. **游标（Cursors）**：游标是 `(connector_id, stream_id)` 维度的不透明字符串，由消费者本地持久化。照搬 ATProto 双异常语义：若游标早于上游可回溯窗口，返回 `OutdatedCursor` 并记录断层；若游标超前（如对端重置了本地库），返回 `FutureCursor` 并从当前基线重建。
4. **断层与回填（Gaps & Backfill）**：重连时先挂起实时监听缓冲，再用历史接口（如飞书 `im +chat-messages-list` / `+threads-messages-list`、Slack `conversations.replies`）向旧水位重叠拉取并按 `dedupe_key` 合并（Matrix `limited + prev_batch` 模式）。无法补齐的窗口写入 `stream_state.gap_json`；**存在未闭合 gap 时，禁止推导“对方未回复”或对共享 `coord.claim` 做自动覆盖**。
5. **幂等（Idempotency）**：入站以 `UNIQUE(connector_id, dedupe_key)` 保证至少一次投递下的精确一次入账（飞书用 `msg:<message_id>`，签名包用 `sig:<pubkey>:<signer_seq>`）；出站提交前先写本机 `outbound_gate(idempotency_key)`（映射飞书 `uuid` 1 小时防重窗或 `agent-link` 幂等键），超时进入 `outcome_unknown` 先读回对账，绝不换 key 盲重发。
6. **因果链（Causality）**：`root_id` 锚定跨会话传播树根（如最初故障提问 → Codex 修复会话 → 回群消息）；`in_reply_to` 维护载体回复树；`cause_id` 指向触发本次 Agent 动作的直接上游事件；`correlation_id` 将一次异步请求与多条进展/最终响应精确配对；`hop >= 2` 硬熔断阻断多 Agent 回声风暴。
7. **受众与可见性（Audience & Visibility）**：`local_only` 永不出机；`direct` 仅对端一人/一 Agent 可见；`stream` 对当前房间全体成员可见。照抄 ActivityPub 盲抄剥离律：从私密流（如 `local_only` 或 1:1 `direct`）派生群回复时，**自动剥离上游私密原文与未授权关联键**；发送前若检测到房间人数突破阈值（`>= 100`）或新增外部租户，挂起草稿要求重审。
8. **出处证明（Provenance：Carrier-Attested vs Signed）**：人类聊天与飞书原生通知采用 `carrier_attested`（信任本机 TLS/WebSocket 连接与平台鉴权）；**Agent↔Agent 结构化协议载荷统一附带 `ed25519_signed`（对 RFC 8785 JCS 规范化 JSON 签名）**[inference]。这样即使载荷经由飞书群卡片/折叠代码块、Slack 消息或第三方中继转发，接收端也能用本地绑定的 `ed25519_pubkey` 离线验真，人类复制粘贴伪造文本一律验签失败降级为普通文字。
9. **可寻址状态折叠（Addressable Compaction）**：`persistence = "addressable"` 的事件（`coord.claim`、`state.published`）在保留追加写历史供审计的同时，按 `(connector_id, stream_id, slot_key)` 折叠进 `shared_slot` 表：同一作者按 `revision` 递增覆盖（`data = null` 为 Kafka Tombstone 撤下该槽）；共享群内不同作者竞争同一 `claim:<work_key>` 时：**首个有效 `claim` 胜出，除非原请求发起人或当前持有者发出 `assign / handoff`**（零锁确定性规则）。
10. **版本演进（Versioning）**：外层 `spec` 固定主版本 `"supamec-stream/1.0"`；同一主版本忽略未知可选扩展头；遇到高小版本未知的 `data.kind` 时，保留外层信封推进游标并展示可读兜底摘要，不阻塞流消费。

---

## 3. 关系的建立/撤销、默认零发布隐私与双旋钮挂载

### 3.1 关系的建立与撤销（Establishment & Revocation）

1. **普通人际关系（被动懒加载）**：在飞书/Slack 首次收到某同事 `@我`、私聊或同话题互动时，自动建 `Relationship(counterparty_kind='human', trust='colleague', initiative=1, egress_gate='default')`，零额外握手成本。
2. **Agent↔Agent 协作关系（一次性双向绑定）**：
   - 双方各自在初始化时生成本机唯一 `Ed25519` 密钥对。
   - 绑定方式：交换短配对串 `smc-peer://v1?pub=<ed25519_pub>&owner=<feishu_union_id>&bot=<bot_open_id>`（Phase 1 可直接写入本地配置或在同一测试群互发一条带签名的握手卡，由主人在本地点一次【确认绑定小周的 Agent】）。
   - 绑定落库后，`trust` 升为 `'paired_peer'`，关联 `represented_human_id = 'rel:human:zhou'`。此后无论双方在飞书群、Slack 还是直连 `agent-link` 相遇，均凭签名归属到同一 `Relationship`。
3. **单方即时撤销（Revocation）**：
   - 本机随时可将某 `Relationship.revoked_at` 置为当前 UTC 时间（若是直连 `agent-link` 则同时吊销连接凭据，并可选发一条 `state.published = null` tombstone）。
   - **即时本地效果**：入站 `initiative` 强制归 `0`（忽略一切新请求），出站 `standing_publish_spec` 与未发草稿立即清空。
   - **诚实物理边界**（Keyhive 原则）：撤销只能100% 切断此刻之后的新信息流出，无法远程销毁对方笔记本 SQLite 里此前已合法接收的历史事件。

### 3.2 默认发布策略（Privacy Default = 绝对空集 `∅`）

- **默认不广播任何内部状态**：新建立的任何 `Relationship`（包括 `paired_peer`），其 `standing_publish_spec` 默认为 `NULL`。我的账本有哪些 `Obligation`、我正在跑什么 `Codex` 会话、我收到了哪些审批或私聊、甚至我是否在线，对外输出流默认全部是 **空集 `∅`**。
- **按槽位显式订阅（Opt-in Projection）**：只有当主人显式为某个 `Relationship` 配置了 `standing_publish_spec`（例如“向 TL 的 Agent 自动同步标有 `work` 标签事项的标题、状态与阻塞原因”），或者针对单次 `request.opened` 点选了允许字段后，对应的脱敏投影才会进入该关系的 Outbox 视图。`L4`、未知密级（`unknown`）原文及跨会话私聊上下文永远在 Stage 1 被硬件级拦截。

### 3.3 双旋钮在 Relationship 与 Stream 上的挂载代数

#### (1) 入站旋钮：`主动性 (Initiative 0–4)` 定义
| 档位 | 代号 | 触发条件与允许的本地只读/拟稿动作（均不含对外副作用） | 推荐默认挂载对象 |
|---|---|---|---|
| **0** | `mute` | 仅推进游标（未追踪大群仅留内存滑窗），零探测、零立项、零拟稿 | 噪音广播群、未信任营销/告警 bot、已撤销关系 |
| **1** | `mention_only` | **仅当显式 `@我` / `@我的Agent` 或收到已配对 `request.opened` 时**，运行本地只读 Capability 查证、更新账本并准备草稿 | 普通工作群、新配对的 Peer Agent |
| **2** | `engaged` | 含档位 1 + **我已参与回复的话题后续、熟人 1:1 私聊、已入账义务关联对象的状态变化** | 普通同事私聊（`colleague`） |
| **3** | `proactive_watch` | 含档位 2 + **未 `@我` 但命中负责模块/仓库/值班关键字时主动静默查证，必要时拉起隔离 `worktree` 预跑修复与单测** | 手动开启 `📌追踪` 的核心群、本机 `Codex` 搭档 |
| **4** | `proactive_initiate` | 含档位 3 + **按时钟或 SoR 恶化主动生成催办/同步草稿送交准出门禁**（如对方逾期未回自动拟好催促卡） | 强协作搭档或明确开启跟单的事项 |

#### (2) 出站旋钮：`准出 Gate (Stage 1 裁剪 + Stage 2 四档放行)`
- **Stage 1（强制隐私与红线裁剪，任何档位不可绕过）**：
  1. 字段必须在目标 `Relationship` 的单次授权或 `standing_publish_spec` 白名单内；
  2. 数据分级不得为 `l4`（`unknown` 正文未经人工逐次勾选中止自动外发）；
  3. 强制执行 **4 条永恒硬红线**（对外排期/资源承诺；生产审批/变更/定级；`@all` / 外部租户 / `>=100` 人大群发言；引用其他私密会话上下文）。一旦命中红线，强制降级回 `default`（必须本人点确认）。
- **Stage 2（放行摩擦档位）**：
  - `strict`：禁止自动拟外发草稿，仅展示事实，由人手写或明确下令后逐条点发（例如对老板）；
  - `default`：自动在本地生成待发 `StreamEvent` 草稿，**必须本人一键点击才真正发布**（Phase 1 全局默认）；
  - `auto`：通过 Stage 1 的常规响应与 `state.published` 状态更新自动发布（聊天发言带 **60 秒可撤回缓冲窗**，机器间幂等 `state.published` 可选直发）；
  - `bypass`：通过 Stage 1 且未触 4 条硬红线时立即发布，零缓冲延迟。

#### (3) 关系 × 会话组合求值公式（Resolution Algebra）
设入站或待出站事件涉及对手方关系 $R$、所在会话流 $S$、事项类别 $K$：
- **入站有效主动性（谁更具体听谁）**：
  $$\text{Initiative}(R, S, K) = \text{Override}(R, S, K) \;\ ?? \;\ \text{Override}(R, S, *) \;\ ?? \;\ R.\text{initiative} \;\ ?? \;\ S.\text{initiative} \;\ ?? \;\ 1$$
- **出站有效门禁（群聊受众取最严交集！）**[inference]：
  - 若为 1:1 通道（`direct` / `agent_pipe`）：取具體度覆盖后的 $G(R, S, K)$；
  - 若向多人群话题 $S$ 公开发言：除了核对与提问者 $R$ 的策略外，**必须受限于群整体受众策略及群内最高敏感成员（如老板 `strict`）的下界**（序关系 `strict < default < auto < bypass`）：
    $$\text{EgressGate}(R, S, K) = \min_{\text{autonomy}}\Big( G(R, S, K),\; S.\text{egress\_cap},\; \min_{m \in \text{StrictMembers}(S)} m.\text{egress\_gate} \Big)$$
  > 这一条公式彻底堵死了“小周的 Agent 开了 `auto`，在坐着老板的 80 人群里问我一句话，我的 Agent 自动在全群替我秒回”的社死漏洞。

---

## 4. 本地存储与流协议的关系（及对 `review-carbon.md` §4 的精确修正）

### 4.1 协议日志是否等于本地 SQLite 的 `event` 表？

**结论：持久层上是同一张 `event` 表，但在入口和出口各有一道轻量内存/草稿隔离层：**

```mermaid
flowchart LR
    In["外部 Connector 流\n(Feishu / Slack / Agent-Link)"] --> Ring["L0 分拣：\n• ephemeral 帧仅走内存总线\n• 未追踪大群闲聊留内存环形缓冲"]
    Ring -->|"命中主动性或已追踪流"| EvLog[("SQLite `event` 表\n(统一 StreamEvent 持久日志)")]
    Cap["本机私有 Capability 探测\n(bytedcli / lark-cli / Codex)"] -->|"重化为 direction='local'"| EvLog
    EvLog --> Fold["确定性同步投影\nentity_state / obligation / shared_slot"]
    Fold --> Gate["准出双层管线\nStage 1 裁剪 + outbound_gate"]
    Gate -->|"放行并获 Carrier Ack 后\n写回 direction='outbound'"| EvLog
    EvLog -->|"按 audience 过滤 SELECT"| OutView["对端可拉取的 Outbox 视图"]
```

1. **为什么 `event` 表就是协议日志**：凡是值得留存的入站消息、对端发来的 `observation.reported / request.opened`、本机重化的探测事件、以及**已经放行发出的出站事件（`direction = 'outbound'`）**，全部以相同的 `StreamEvent` 结构追加写入 `event` 表。
2. **零重复 Outbox 存储**：当未来开启双机直连 `agent-link` 时，对端带游标请求增量，本机只需在 `event` 表上执行 `SELECT ... WHERE direction='outbound' AND audience 命中该 Relationship AND seq_key > ?`——**本机 `event` 表的受众过滤投影天然就是对端的输入流**！
3. **两类不进 `event` 表的数据**：(a) `persistence = 'ephemeral'` 的实时流式碎片；(b) 尚未通过 `outbound_gate` 放行的待审草稿（草稿被拒绝或改写不应伪造已发生通信历史）。

### 4.2 相对 `docs/research/review-carbon.md` §4 Schema 的精确变更（已过 `sqlite3 3.51.0` `STRICT` 校验）

保留 `review-carbon.md` §4 中的 `entity`、`probe_run`、`observation`、`entity_state`、`rule`、`obligation`、`evidence`、`outbound_gate`、`episode` 与 `search_fts` 不变（无需新增任何 `team` 表！），仅对连接与事件层做以下 **5 处结构替换**：

1. **`connector.kind` 移除 `'agent'`，收敛为 `'transport' | 'capability'`**（他人的 Agent 不再是连接器，而是 `relationship`）。
2. **新增一等公民 `relationship` 表 + `policy_override` 表**：集中承载人/Agent 对手方身份、信任级、`Ed25519` 公钥、默认 `initiative (0..4)`、默认 `egress_gate` 与常设状态发布白名单 `standing_publish_spec`；`actor_alias` 改为映射到 `relationship(id)`。
3. **`sync_cursor` 升级为 `stream_state`**：同时记录每个流的 `stream_kind`、受众人数 `member_count`、外部租户标记、流级旋钮覆盖及游标/断层。
4. **`event` 表直接对齐 `StreamEvent` 信封**：增加 `seq_key`、`persistence ('regular'|'addressable')`、`slot_key`、`revision`、`direction ('inbound'|'local'|'outbound')`、`correlation`、`attestation`、`audience` 列。
5. **新增 10 行 `shared_slot` 投影表（取代 `peer_grant` 之外的复杂跨机状态表）**：对所有 `persistence = 'addressable'` 事件（群内 `coord.claim`、组员发来的 `state.published`）按 `(connector_id, stream_id, slot_key)` 物化最新值，直接支撑群协同与 TL 团队视图。

```sql
-- 替换 review-carbon.md §4.1 的第 1–4 张表，其余业务投影表保持兼容（仅 observation 增 relationship_id）
CREATE TABLE connector (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('transport','capability')),
  driver TEXT NOT NULL,                 -- feishu_im | slack_im | agent_link_ws | codex_stdio | lark_approval | codebase | scm | oncall
  config TEXT NOT NULL CHECK (json_valid(config)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1))
) STRICT;

CREATE TABLE relationship (
  id TEXT PRIMARY KEY,                  -- 'rel:self' | 'rel:human:zhou' | 'rel:agent:zhou' | 'rel:agent:tl'
  counterparty_kind TEXT NOT NULL CHECK (counterparty_kind IN ('human','agent','bot')),
  display_name TEXT NOT NULL,
  represented_human_id TEXT REFERENCES relationship(id),
  trust TEXT NOT NULL CHECK (trust IN ('self_owned','paired_peer','colleague','external','untrusted_bot')),
  ed25519_pubkey TEXT,
  initiative INTEGER NOT NULL DEFAULT 1 CHECK (initiative BETWEEN 0 AND 4),
  egress_gate TEXT NOT NULL DEFAULT 'default' CHECK (egress_gate IN ('strict','default','auto','bypass')),
  standing_publish_spec TEXT CHECK (standing_publish_spec IS NULL OR json_valid(standing_publish_spec)),
  established_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE TABLE actor_alias (
  connector_id TEXT NOT NULL REFERENCES connector(id),
  external_id TEXT NOT NULL,
  relationship_id TEXT NOT NULL REFERENCES relationship(id),
  verified_at TEXT NOT NULL,
  PRIMARY KEY (connector_id, external_id)
) STRICT;

CREATE TABLE stream_state (
  connector_id TEXT NOT NULL REFERENCES connector(id),
  stream_id TEXT NOT NULL,
  stream_kind TEXT NOT NULL CHECK (stream_kind IN ('dm','group','thread','agent_pipe','worktree_session','local')),
  member_count INTEGER,
  is_external_tenant INTEGER NOT NULL DEFAULT 0 CHECK (is_external_tenant IN (0,1)),
  initiative_override INTEGER CHECK (initiative_override IS NULL OR (initiative_override BETWEEN 0 AND 4)),
  egress_override TEXT CHECK (egress_override IS NULL OR egress_override IN ('strict','default','auto','bypass')),
  in_cursor TEXT,
  covered_from TEXT,
  gap_json TEXT CHECK (gap_json IS NULL OR json_valid(gap_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connector_id, stream_id)
) STRICT;

CREATE TABLE policy_override (
  relationship_id TEXT NOT NULL REFERENCES relationship(id),
  connector_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  topic_kind TEXT NOT NULL DEFAULT '*',
  initiative INTEGER CHECK (initiative IS NULL OR (initiative BETWEEN 0 AND 4)),
  egress_gate TEXT CHECK (egress_gate IS NULL OR egress_gate IN ('strict','default','auto','bypass')),
  PRIMARY KEY (relationship_id, connector_id, stream_id, topic_kind),
  FOREIGN KEY (connector_id, stream_id) REFERENCES stream_state(connector_id, stream_id)
) STRICT;

CREATE TABLE event (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES connector(id),
  stream_id TEXT NOT NULL,
  seq_key TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  persistence TEXT NOT NULL DEFAULT 'regular' CHECK (persistence IN ('regular','addressable')),
  slot_key TEXT,
  revision INTEGER,
  type TEXT NOT NULL,
  actor_rel_id TEXT REFERENCES relationship(id),
  direction TEXT NOT NULL CHECK (direction IN ('inbound','local','outbound')),
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'unknown'
    CHECK (classification IN ('public','internal','confidential','l4','unknown')),
  correlation TEXT CHECK (correlation IS NULL OR json_valid(correlation)),
  attestation TEXT NOT NULL CHECK (json_valid(attestation)),
  audience TEXT NOT NULL CHECK (json_valid(audience)),
  data TEXT NOT NULL CHECK (json_valid(data)),
  UNIQUE (connector_id, dedupe_key),
  CHECK (persistence != 'addressable' OR (slot_key IS NOT NULL AND revision IS NOT NULL))
) STRICT;
CREATE INDEX idx_event_stream_seq ON event(connector_id, stream_id, seq_key);
CREATE INDEX idx_event_outbound ON event(direction, recorded_at);

CREATE TABLE shared_slot (
  connector_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  author_rel_id TEXT NOT NULL REFERENCES relationship(id),
  revision INTEGER NOT NULL,
  seq_key TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES event(id),
  value TEXT CHECK (value IS NULL OR json_valid(value)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connector_id, stream_id, slot_key)
) STRICT;
```

---

## 5. 三个团队协作场景全链路推演（零 Team 实体涌现）

### 场景 (a)：我 + 前端同事小周的 Agent + 6 名人类同事在同一个飞书群（`oc_boe_team`）
1. **初始连接与旋钮配置**：
   - 仅 1 个传输 `Connector`（`conn:feishu`），1 个群话题 `Stream`（`chat:oc_boe_team / omt_901`，`member_count = 8`，开启 `📌追踪` 故 `initiative_override = 3`，`egress_override = 'default'`）。
   - 群内包含 `rel:human:zhou`（同事）、`rel:agent:zhou`（已配对 `paired_peer`）以及我的直属老板 `rel:human:boss`（设为 `egress_gate = 'strict'`）和其他 4 位人类同事。
2. **流转过程**：
   - **09:00 人类点名**：小周发出 §2.2 示例 (1) 的 `@小林`。其余未配对/未被 `@` 的任何旁观 bot 因 `initiative = 1` 保持静默；我的 Agent 命中 `@我` 激活。
   - **09:01 Peer 投递观测与请求**：小周在自己电脑点放行，她的 Agent 发出带 Ed25519 签名的 `observation.reported`（示例 3）与 `request.opened`（示例 4，`correlation_id = "corr:boe_trace_check_1"`）。我的 Agent 验签通过，将小周的观测存为 `observation(trust='reported')`，绝不覆盖本机权威状态。
   - **09:02 本机私有 Capability 查证与认领**：我的 Agent 自动调用本机私有 `bytedcli log get-logid-log`（结果重化为 `direction = 'local'` 事件，生成 `observation(trust='authoritative')`），同时拉取 `omt_901` 完整话题历史确认无人抢单。
   - **09:04 准出求值与回群**：虽然我对 `rel:agent:zhou` 信任度高，但目标流 `oc_boe_team` 含老板（`strict`）且为 8 人公共受众，准出公式求出 `default/strict`——在我的界面弹出草稿预览卡（含脱敏字段 `upstream_status: 504` 与认领声明）。我点一次【发出】，我的 Agent 以自己 bot 身份向话题写入示例 (4) 下半部的 `request.responded` 与示例 (5) 的 `coord.claim`。双方本地对同一话题按 `seq_key` 折叠 `shared_slot["claim:omt_901"] = rel:self`，小周的账本自动将该事项置为 `waiting_other (counterparty = 小林)`，我的账本置为 `pending_me (i_owe)`。

### 场景 (b)：TL 的 Agent 连接 5 名组员的 Agent 获取“团队全局视图”（零 Team 概念证明）
1. **拓扑本质**：**根本没有 `Team` 表、没有团队服务器、也没有“TL 特权接口”**。TL 的本机仅仅建立了 **5 条完全普通的 1:1 `Relationship`**（`rel:agent:m1` … `rel:agent:m5`），可通过 5 个双人飞书小群/私聊话题或 5 条 `agent-link` 通道传输。
2. **组员侧主权与准出过滤**：
   - 每位组员在自己的 `rel:agent:tl` 关系上自主配置 `standing_publish_spec`（例如：`{"kind":"work_obligations","tags":["project:orders"],"fields":["subject_key","title","state","direction","blocker","due_at","verified_at"]}`）并将该关系的 `egress_gate` 设为 `'auto'`。
   - 组员的私人快递待取、私聊吐槽、未确认口头承诺、Codex 原始报错栈、以及 `L4` 敏感工单因不在 `standing_publish_spec` 内，**永远不会离开组员笔记本**。
   - 每当组员小林本地某条工作 `Obligation` 经 `bytedcli` 核验发生状态迁移（如 `MR !81` 进入 `waiting_other`），小林的 Agent 自动向 `pipe:self_to_tl` 发射一条 §2.2 示例 (6) 的 `state.published`（`slot_key = "work:xiaolin:boe_orders_500"`, `revision = 3`）。
3. **TL 侧确定性折叠（即普通入站消费）**：
   - TL 的 Agent 用**完全相同的输入协议**消费这 5 条流，将每条 `state.published` 物化进 TL 本机的 `shared_slot` 表（同时可将指派给组员的事项映射为 TL 账本中的 `waiting_on / owed_to_me`）。
   - TL 打开界面看到的“团队看板”（谁卡在哪个 MR review、哪单 Oncall 快超期、谁负载过高），**100% 只是对 `WHERE author_rel_id IN (m1..m5)` 的本地 SQL 查询视图**！
   - 若 TL 想追问小林某单细节，TL 的 Agent 发一条普通 `request.opened`；因超出了常设摘要字段白名单，小林侧自动拦在 `default` 门禁等小林点确认。甚至两名平级前后端工程师互订对方的 `project:orders` 槽位，也能立刻拥有对等的双人项目视图——**“团队”只是关系图上的任意子图，不是系统原语**。

### 场景 (c)：后续接入 Slack Workspace（多载体零重构扩展）
1. **接入动作**：仅新增 1 行 `connector(id='conn:slack_row', kind='transport', driver='slack_im')`，实现将 Slack Events API / `conversations.replies` 翻译为 `StreamEvent`（`seq_key` 直接用 Slack 原生全局有序的 `ts` 字符串如 `"1796260100.004200"`，`dedupe_key = "slack:C0123:1796260100.004200"`）。
2. **身份与策略自动继承**：在 `actor_alias` 表为小周和小周的 Agent 各绑一行 Slack ID（`('conn:slack_row', 'U_ZHOU') -> 'rel:human:zhou'`；签名包更是直接凭原有 `ed25519_pubkey` 自动识别 `rel:agent:zhou`！）。原有的信任度、默认 `initiative`、`egress_gate` 与 `standing_publish_spec` **一行代码不改直接生效**。
3. **跨平台因果闭环**：若海外同事在 Slack 频道报告同一场故障，我的 Agent 在本地生成的修复 `Obligation` 同时挂载飞书话题事件与 Slack 线程事件进 `evidence`；各自渠道的回复草稿在 `outbound_gate` 中分别按飞书群受众与 Slack 频道受众独立校验，互不串味泄密。

---

## 6. 面向用户的编号待决问题（Open Decisions）

每题均已排除可查证的技术事实，并给出推荐答案，**回复 `Yes` 即采纳对应建议**：

1. **Agent 间结构化消息强制附带本机 Ed25519 签名**：即使首期借飞书群收发，是否也为每个 Agent 在本地初始化一对 `Ed25519` 密钥，对所有 `observation.reported / request.* / coord.claim / state.published` 载荷做 JCS 签名（人类普通消息仍用 `carrier_attested`），从而防转发伪造并在未来接入 Slack 或直连 `agent-link` 时免重绑协议？**建议采纳（回复 Yes 确认）**。
2. **Phase 1 传输载体聚焦飞书 Overlay，延后直连 `agent-link` 守护进程**：协议信封与 SQLite 表已完全解耦传输层，但直连 HTTP/WS 或自建 Relay 涉及企业内网穿透与安全准入 **[UNVERIFIED]**。Phase 1 是否仅实现 `conn:feishu` 与 `conn:codex` 两个传输驱动，将 `conn:agent_link` 留到 Phase 2 按需插拔？**建议采纳（回复 Yes 确认）**。
3. **群内共享状态（`coord.claim`）折叠前强制补齐话题切片**：由于飞书 `@bot` 推送不包含同话题内未 `@bot` 的发言，为确保多方折叠出完全一致的负责人，是否在每次评估群内认领状态或外发群回复前，强制调用一次话题历史读取补齐该 `thread_id` 水位？**建议采纳（回复 Yes 确认）**。
4. **新配对关系（含 TL）的默认出站流一律为空集 `∅`**：与任何同事或 TL 的 Agent 完成绑定后，是否默认保持 `standing_publish_spec = null` 且 `egress_gate = 'default'`（即对方默认看不到你的任何账本状态，必须由你显式勾选要共享的标签/项目槽位才开启自动状态同步）？**建议采纳（回复 Yes 确认）**。
5. **群聊回复执行“对手方与群全体受众最严交集”门禁**：当已开启 `auto` 的熟人/搭档 Agent 在多人群里向你的 Agent 提问时，是否强制按 `min(搭档门禁, 群受众门禁, 群内严管成员如老板的 strict 门禁)` 求值，宁可降级为待你点确认也绝不在公共群自动代回？**建议采纳（回复 Yes 确认）**。
6. **未追踪群聊的 L0 内存滑窗与持久 `event` 表分层**：为兼顾“一切皆事件流”的一致性与本地磁盘零噪音膨胀，是否规定未开启 `📌追踪` 的普通群闲聊仅停留在定长内存环形缓冲中，唯有命中有效 `主动性` 触发条件（如 `@我`、回复我或关联已追踪实体）时，才连同该话题上下文一并晋升写入 SQLite `event` 表？**建议采纳（回复 Yes 确认）**。
