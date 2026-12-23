# 整体架构问题与目标差距审计（Architecture Gap Audit）

日期：2026-12-22  
基准分支与提交：`feat/session-model-connect-reading` @ `41efadb`  
关联前置设计：[07-session-model-design.md](./07-session-model-design.md)、[08-session-model-technical.md](./08-session-model-technical.md)、[09-connect-and-usage.md](./09-connect-and-usage.md)

本文档基于对当前仓库全量核心代码、审计报告（`.audit/`）及 2026 年前沿 Agent 架构基准的逐行核对，系统性梳理当前项目偏离最初设想的**整体架构根因**，并逐层对照：**理想目标态应该是什么样**、**代码现状实际是什么样（附精确路径与行号）**、**到底缺少什么或哪里写反了**，以及**由此引发的系统级问题**。

---

## 1. 整体架构诊断总览：四大系统性症结

经历 12 月两轮重构后，项目在持久化状态机、独立验证（`HOST_FACTS`）、双脑物理隔离与出站安全闸门上打下了扎实底座；但从整体架构视角看，产品依然没有跑出「**能派助手出去的 SuperAgent 星环 + 任意场景同构左会话右应用 + 懂分寸的主动数字分身 + 会推理自进化的主权大脑**」的体感。

根本原因不是单点功能没写完，而是**整体架构存在四大结构性矛盾**：

1. **矛盾一：「流水线中心（Pipeline-First）」与「会话-应用同构（Session-App-First）」两代架构叠加未收口**
   - 早期架构围绕「事件 → 片段 → 线索 → 待办」后台流水线设计；`07/08` 在外层套上了同构 `SessionRecord` 目录，但底层**输入协议仍是 3.5 套分裂结构**，**扩展宿主分裂为 `AppMarket` 与 `ScenarioLoader` 两套互斥死锁通道**，**自进化分裂为 `EvolutionService` 与 `LearningService` 两套并行系统**，**注意力门禁分裂为 `AttentionEngine` 与 `core/reading` 两套不互通逻辑**。外壳看似统一，内核多轨并行且互相卡死。
2. **矛盾二：「写入时开环预塞（Eager Push）」取代了「零税落盘 + 运行时闭环觅食（Zero-Tax Store & Agentic Pull）」**
   - 无论是消息入站时对每条非静音群消息默认触发大模型 `judge + digest`（造成 **7.37 倍写入 Token 税**），还是每轮对话前强行检索 Top-4 碎片塞进 System Prompt（**每轮击穿 Prefix KV-Cache**），系统都在试图用「静态预塞」喂养模型；反而在模型真正运行时，缺少跨会话原始事件切片工具（`L2 slice_read`）、沙箱脚本过滤管道与 `PageIndex` 大模型目录导航，导致**平时空转烧钱、真到复杂推理时却拿不到完整上下文**。
3. **矛盾三：「一刀切硬阻断（Fail-Closed Blocker）」取代了「能力分级授权与异步挂起（Graded Capability & Suspend-for-Approval）」**
   - 安全边界本应做「分级放行 + 越界挂起审批」，但当前多处实现直接阉割了主路径能力：`AppMarket` 场景包被 Schema 锁死为 `simulation`（禁 MCP、禁读流、禁真实动作）；MCP Server 遇到非 `always_allow` 的派兵工具（`invoke_subagent` / `harness_spawn`）不建审批单而是直接报错 `isError: true`；编排器一刀切封禁所有受控脚本过滤管道；数字分身把任何带引用回复、链接预览卡、图片的正常聊天统统打成 `untrustedInput` 强制降级为人工点击。**安全闸门修好了，但把 SuperAgent 的手脚也一并锁死了。**
4. **矛盾四：「单轮同步请求-响应（Single-Turn Sync Slice）」限制了常驻异构智囊星环与双向主动分身**
   - 多智能体协同被 270 行关键词正则压成单轮同步切片（75% 慢尾直接强杀），本该协助主人深度思考的 `Fable` 被拉去干限时抓数据的苦力，且外部 ACP 运行时（Claude Code / Codex）一接管就彻底绕过内部编排循环；数字分身也只绑在被动入站 `message.created` 钩子上，缺少由「持久化定时器 + 状态差分」驱动的主动出站跟进与漏报（Missed-Need）在线校准闭环。

### 整体五层架构现状全景对照图

> 图例：`[✅ 已达前沿可复用]` ｜ `[⚠️ 半成品/未接通]` ｜ `[❌ 缺失或方向写反]`

```mermaid
flowchart TB
  subgraph L5["第 5 层：同构交互外壳层（左 Session 条目 · 右专属 App Surface）"]
    S_Chief["✅ 幕僚总控台 & 线索画布"]
    S_IM["⚠️ 工作会话（按人/群同构，缺主动出站催办草稿）"]
    S_Code["❌ Code 工作树（点击直接跳单次聊天流，缺三区研发工作台）"]
    S_App["❌ 炒股/休闲扩展 App（被双轨 Schema 锁死在纯模拟模式）"]
  end

  subgraph L4["第 4 层：同构场景宿主层（ScenarioHost）"]
    H_Split["❌ AppMarket（有 UI 无真工具/真动作） vs ScenarioLoader（有工具无 UI/不进左栏）双轨死锁"]
  end

  subgraph L3["第 3 层：双核智能执行层（Orchestrator Ring + Proactive Twin）"]
    R_Loop["✅ HarnessAgentLoop WAL 检查点 + HOST_FACTS 独立重跑验证"]
    R_Cache["❌ ContextAssembler 动态拼 SystemPrompt + LCM 滑动折叠双杀 KV-Cache"]
    R_Ring["❌ 270 行正则路由 + Fable/Opus 平权抓切片 + 禁脚本管道 + ACP 派兵报错"]
    R_Twin["❌ 分身纯被动触发 + 群未@一刀切禁言 + 引用/卡片强制降级 ask + 缺漏报自愈"]
    R_Gate["✅ OutboundGate + 五档主动条 + 60s 真实倒计时撤回 + 全局 Stop"]
  end

  subgraph L2["第 2 层：主权大脑与 RSI 自进化层（Sovereign Brain）"]
    B_Base["✅ Work/Private 双脑物理隔离 + 双时态 Claims + CJK FTS5 + CSR PPR 图谱"]
    B_QA["❌ /api/brain/ask 仅 28 行分词重叠截单句（零 LLM 推理，PageIndex 悬空）"]
    B_Mem["❌ 缺 L0/L1/L2 指针分层与跨会话 L2 因果窗读取；Work 脑内缺受众交集隔离视图"]
    B_RSI["⚠️ SPRT 晋升门已建好，但双套学习引擎并存、缺分身改稿与漏报学习闭环"]
  end

  subgraph L1["第 1 层：统一事件源接入与零税感知漏斗（Source Protocol）"]
    I_Proto["❌ Change / SignalV1(>=10s) / CardSignal / Presence 3.5 套协议分裂，缺 >8KB Blobs 卸载"]
    I_Tax["❌ core/reading 对每条非静音群消息跑写时 LLM judge + digest（7.37x Token 税）"]
  end

  L1 --> L2 --> L3 --> L4 --> L5
```

---

## 2. 底座护城河盘点：已达前沿、必须完整保留的 5 大资产（`✅`）

在动手修补架构断层前，必须明确当前仓库中**已经做到行业第一梯队、严禁推倒重造**的核心资产：

| 核心资产 | 代码落点 | 为什么已达前沿水平 |
|---|---|---|
| **持久化执行循环与工具级崩溃恢复** | [agent-loop.ts](../../core/harness/agent-loop.ts#L1-L13), [agent-loop.ts](../../core/harness/agent-loop.ts#L142-L205) | 基于 `@earendil-works/pi-agent-core` 封装预执行 WAL 检查点（`beginToolCheckpoint` / `completeToolCheckpoint`），按 `replay: 'safe' \| 'unsafe'` 区分幂等重放与副作用阻断，可靠性优于多数开源内存态 Agent 框架。 |
| **证伪优先的独立验证门（`HOST_FACTS`）** | [verifier-evidence.ts](../../core/harness/verifier-evidence.ts#L41-L112), [dag-auto-verifier.ts](../../core/harness/dag-auto-verifier.ts#L1-L90) | 强制 `verifierSessionId !== claimedBySessionId` 异体复核；宿主绕开子 Agent 自述，独立对 Git Worktree 做 Diff 并重跑测试命令（`rerunByHost: true`），天然免疫子 Agent 幻觉报喜。 |
| **跨 Agent 污点传播 + Nonce 围栏 + 钥匙串凭据隔离** | [antigravity-delegation-tools.ts](../../core/chief/tools/antigravity-delegation-tools.ts#L246-L277), [context-assembler.ts](../../core/chief/context-assembler.ts#L45-L63) | 私密脑（`L4`）数据一旦进入上下文即打上不可洗白污点，物理阻断向外部公网/群聊外发；外部文本用随机 Nonce XML 围栏包裹；API Key 全量迁入系统 Keychain，SQLite 零明文密钥。 |
| **五档主动程度 + `OutboundGate` + 60 秒真实倒计时撤回** | `core/outbound/`、[inbound.ts](../../core/sessions/inbound.ts#L115-L124) | 所有外发动作统一收敛过闸，支持 `observe / suggest / ask / auto_undo / silent_auto` 五档调节、60 秒可见倒计时撤回窗口、防 AI 死循环互聊标记（`hasAiAvatarMarker`）以及一键全局 `Stop` 冻结。 |
| **双脑物理隔离 + 双时态事实库 + CJK FTS5 + CSR PPR 图谱 + SPRT 晋升门** | [claims-store.ts](../../core/knowledge/claims-store.ts), `cjk-fts.ts`, `csr-brain-slot.ts`, [page-index.ts](../../core/knowledge/memory/page-index.ts), [service.ts](../../core/learning/service.ts) | Work/Private 独立 Git 仓库与句柄级隔离；`valid_from/to` + `recorded_at` 双时态事实表；零外部依赖的个性化 PageRank 图检索与确定性章节树提取；以及防自改劣化的 SPRT 统计回放门与 `~/.agents/skills` 跨 CLI 技能共享层。 |

---

## 3. 八大整体架构问题逐项深剖（理想态 vs 现状 vs 缺失项 vs 架构后果）

---

### 3.1 问题一（输入与感知层）：分裂的 3.5 套输入协议与 `7.37×` 写入 Token 税

#### 【理想目标态：应该是什么样】
1. **单一标准化 Source 事件信封（类 CloudEvents 契约）**：所有外部世界输入（飞书/微信/Slack/GitHub、券商秒级行情 WebSocket、智能家居/传感器、网页巡检）统一封装为同一套 `SourceEnvelope`，显式声明**三种流模式（`stream_mode`）**：
   - `impulse`（离散脉冲：1:1 私聊、明确 `@我`、告警触发、PR 指派）；
   - `stream`（高熵连续对话流：未 `@` 的活跃项目群、讨论频道）；
   - `state_delta`（高频结构化状态流：秒级股票盘口 Tick、CI 进度、持仓净值波动）。
2. **\$0 写入税原始日志底座（Raw Event Log + Blobs 卸载）**：任何事件进入系统第一步只做微秒级 SQLite WAL 顺序追加 + CJK FTS5 倒排索引；超过 `8KB` 的大载荷（长 Diff、网页 DOM、多图元数据）自动卸载至 `blobs` 表，主事件表只保留轻量元数据与摘要锚点，**落盘阶段 Token 消耗严格为 \$0**。
3. **按流模式分级的唤醒漏斗**：
   - `state_delta` 高频流由**纯代码确定性 Actor**在内存中做状态折叠与阈值守卫（如「跌破止损位 3% 且成交量放大 2 倍」），直接通过 SSE 刷新右侧炒股/监控 App 视图；**未跨过业务阈值前绝不唤醒大模型**；
   - `stream` 群聊流默认静默落盘，仅在命中**高信息香农锚点**（决定、截止期、风险升级、主人在场负责模块）或达到**窗口熵增阈值 / 闲置边界**时，才打包做一次增量提取；普通闲聊直接跳过 LLM。

#### 【代码现状：现在实际是什么样】
1. **仓库内并存 3.5 套互不兼容的输入契约**：
   - IM 与 GitHub 走 `Change` 协议（[domain.ts](../../core/domain.ts#L86-L94)）；
   - 第三方场景轮询走 `observation.v1` 的 `SignalV1` 协议（[observation-source.ts](../../core/connectors/observation-source.ts#L7-L28)），且被 Schema 硬编码限制轮询间隔 `pollIntervalMs >= 10_000`（最低 10 秒，见 [scenario-manifest.ts](../../core/extensions/scenario-manifest.ts#L18-L20)）；
   - 旧连接器走 `CardSignal`（`core/connectors/signal-protocol.ts`）；
   - 设备在线状态另走一套 `PresenceSnapshot`（`core/proactivity/presence-collector.ts`）。
2. **全量写时 LLM 流水线造成 `7.37×` Token 放大**：
   - 在 [work.ts](../../core/reading/work.ts#L114-L131) 中，只要会话未手动静音且未命中简单屏蔽规则，每一条群消息（`direct=0`）都会进入 `reading_items` 调度 `judge`（大模型结构化提取）并在 15 分钟窗口进入 `digest`（大模型摘要）及后续 `graph / deep`。
   - 仓库自身的实测审计报告 [report.md](../../.audit/connect-reading/report.md#L11) 已证实：100 条常规消息（原始正文仅 `3,262` tokens）经过 `core/reading` 后消耗了 **`24,057` tokens（整整 `7.37×` 写入放大税）**；即便在 [09-connect-and-usage.md](./09-connect-and-usage.md#L334) 的规划模型下，15 个活跃群一天也要空烧约 \$4.73（月均 ~\$142）。
3. **无大载荷 `blobs` 卸载层**：大体积原始 payload 直接混存于 SQLite 行内，高频扫描时易污染缓存页。

#### 【缺失与错位清单】
- ❌ **缺** 统一三态 `SourceEnvelope`（`impulse / stream / state_delta`）协议及 WebSocket/SSE 推流接入契约（当前 `observation.v1` 最低 10 秒轮询，根本接不了实时行情与高频看板）。
- ❌ **缺** 高频状态流的 `0-Token` 确定性状态折叠算子（Stateful Reducer）直推右侧 App UI 的旁路通道。
- ❌ **缺** 大载荷 `>8KB` 独立 `blobs` 卸载表。
- ❌ **写反** 把原本应「按需读取 / 高信息锚点触发」的群聊理解做成了「每条非静音消息必过 LLM `judge + digest`」的写时重税流水线。

#### 【导致的整体架构问题】
一旦接入真实的十几个微信/飞书活跃群或高频股票行情源，系统要么被 `10s` 轮询限制卡死实时性，要么在后台疯狂空烧用户的 API 额度与订阅配额。

---

### 3.2 问题二（运行时上下文层）：两处内核级 Prefix KV-Cache 自毁与短视步数上限

#### 【理想目标态：应该是什么样】
1. **100% 字节级静态 System Prompt 前缀**：System Prompt 只放 `工具定义 + 核心规则 + 技能目录签名 + L0 冻结版主人核心画像（<2KB，仅夜间睡眠期更新）`，在同一会话多轮执行期间保持 **100% 字节不变**，确保云端推理引擎 90%+ 的 Prefix KV-Cache 命中率（成本降低 75%~90%，首字延迟降低 60%+）。
2. **动态信息一律追加至对话尾部（Tail Append-Only）**：当前时间戳、路由提示、外部检索块、本轮临时观测统一作为尾部独立上下文块追加，绝不污染头部前缀。
3. **高水位分块压缩（Block-Epoch Compaction）**：历史工具输出保持原封不动以命中前缀缓存；仅当上下文总利用率跨过 `75%` 高水位线时，才一次性将最老的 `40%` 轮次冻结归档为一个不可变 `LCM Summary Node`。
4. **按角色分级的长程预算**：前台对话保持敏捷，后台调研助手（`Opus`）与编码执行助手（`Codex`）支持 `40~100` 步工具循环与可配置长程 Token 预算。

#### 【代码现状：现在实际是什么样】
1. **第一处缓存自毁（System Prompt 每轮动态拼接）**：
   - [context-assembler.ts](../../core/chief/context-assembler.ts#L482-L520) 虽然形式上拆出了 `buildStablePrefix` 和 `buildDynamicTail`，但在第 `519` 行直接执行了：
     ```ts
     const fullInstructions = dynamicTail ? `${stablePrefix}\n\n${dynamicTail}` : stablePrefix
     ```
   - 而 `dynamicTail` 里包含了每轮变化的**毫秒级时间戳 `Current Turn Timestamp: ${input.nowIso}`**（第 `484` 行）、**每次新生成的 32 位随机十六进制 `nonce`**（第 `510-512` 行）以及**随当前问题实时变化的 Top-4 检索片段 `rawMemoryContext`**（第 `493-497` 行）。这导致传给模型的 `systemPrompt` 每轮都发生字节漂移，后续所有历史消息序列的 KV-Cache 每轮全部失效重算。
2. **第二处缓存自毁（LCM 滑动窗口每步原地篡改历史消息）**：
   - [lcm.ts](../../core/harness/lcm.ts#L167-L177) 在**每一次组装消息时**计算滑动边界 `staleBoundary = Math.max(0, combinedRaw.length - this.keepRecentMessages)`（默认 `keepRecentMessages = 6`），把边界之外大于 200 字符的 `tool` 输出原地替换成 `[LCM Tier-1 folded tool result...]`。
   - 这意味着 Agent 每多调一次工具，`staleBoundary` 就向后滑动一格，**历史消息数组中间的某一条旧消息内容就被原地改写一次**，精确击穿从该位置往后的全部增量 KV-Cache。
3. **短视硬编码循环上限**：
   - [agent-loop.ts](../../core/harness/agent-loop.ts#L101-L102) 默认锁死 `maxTurns = 8`、`budgetTokens = 64_000`。面对真实多文件重构或深度跨源调研，8 步工具调用往往刚读完目录结构就触发预算强停。

#### 【缺失与错位清单】
- ❌ **写反** `ContextAssembler.assemble()` 把 `stablePrefix` 和每轮必变的 `dynamicTail`（含新随机 `nonce` 与 `nowIso`）重新拼回了同一个 `fullInstructions` System Prompt。
- ❌ **写反** `LcmContextManager` 用「每步滑动窗口原地改写旧工具输出」代替了「75% 高水位线一次性分块冻结」。
- ❌ **缺** 会话级固定 Nonce（Session-Scoped Nonce）与按角色（Thinker / Scout / Executor）区分的长程 `maxTurns` / `budgetTokens` 预算档位。

#### 【导致的整体架构问题】
多轮长任务中每一轮都在为完整历史重复支付全额 Prefill Token 成本与首字等待时间，且超过 8 步的复杂工程与深度调研无法走完闭环。

---

### 3.3 问题三（多智能体编排与智囊星环层）：`Fable / Opus / Codex` 角色倒挂、禁脚本觅食管道与 ACP 派兵断路

#### 【理想目标态：应该是什么样】
1. **真正的异构智囊星环（Asymmetric Orchestrator Ring）**：
   - **`Fable`（主思考与决策分析官 / Lead Thinker）**：始终守在干净、高信噪比的主上下文中，**绝不亲自下场翻几万行原始日志或网页**；专门负责拆解问题假设、向后台派发侦察契约、审视证据冲突、挑战盲点，协助主人做高维思考与决策。
   - **`Opus`（重装深度调研官 / Heavy Scout）**：领受 `Fable` 的调研任务单，在后台异步跨代码库、跨大脑知识库、跨外部网页深挖，自带**受控只读脚本过滤能力**，将十万字原始材料浓缩为带精确出处指针（`file:line` / `event:seq`）的 `2KB` 结构化证据简报交回 `Fable`。
   - **`Codex / Claude Code`（隔离工作树执行官 / Worktree Executor）**：领受明确方案，在独立 Git Worktree 中改代码、跑编译与单测，完成后交由宿主 `HOST_FACTS` 独立复核。
   - **点对点指针交接（Peer Pointer Handoff）**：助手之间通过 Run Board 传递文件与事件坐标指针，不把中间海量原始输出灌爆 `Fable` 的主窗口。
2. **受控沙箱脚本觅食管道（Programmatic Tool Filtering）**：允许 `Opus` 在无外网、只读挂载的沙箱中执行轻量 Python / Node / SQLite 只读查询脚本，对批量工具返回做本地过滤、聚合、排序后再送入模型上下文（实现 `100:1` 上下文信噪比压缩）。
3. **外部 ACP 运行时全能力桥接**：当主会话由外部 Claude Code / Codex CLI 驱动时，依然能顺畅调用宿主 MCP 的 `invoke_subagent` / `send_message` 组建星环，需审批动作进入挂起队列而非直接报错失败。

#### 【代码现状：现在实际是什么样】
1. **270 行关键词正则路由强套死板模板**：
   - [intent-router.ts](../../core/chief/intent-router.ts#L82-L350) 用硬编码中英文正则数词频，把所有请求强行分进 `direct / parallel_readonly_swarm / plan_act_verify` 三个固定槽位。
2. **`Fable`（`analyst`）与 `Opus`（`researcher`）被平铺成同质抓切片苦力，角色彻底倒挂**：
   - 在 [adaptive-plan.ts](../../core/chief/stages/adaptive-plan.ts#L121-L135) 与第 `240-266` 行中，`workerRoles` 只是一个扁平轮询数组 `['researcher', 'analyst', 'kb_reader']`；系统按 `idx % workerRoles.length` 机械派发完全同质的 `[Read-Only Slice: ...] Find evidence for: ...` 原始搜集子查询！
   - 更严重的是，这次派工被包裹在**单轮同步阻塞等待**中，且设置了 `slowTailAbortFraction`（75% 预算时间一到，直接 `interruptSession(..., 'slow_tail_timeout')` 强杀仍在深挖的后台调研助手，见第 `269-274` 行）。
3. **完全封禁脚本过滤管道**：
   - [workflow.ts](../../core/harness/workflow.ts#L85-L106) 仅允许最多 16 步静态 JSON 工具调用，对任何脚本或管道计算一刀切抛出 `workflow_shell_forbidden`，导致所有原始搜索结果只能原样塞进 LLM 上下文硬啃。
4. **外部 ACP 运行时一旦启用即脱离星环且派兵报错**：
   - [acp-turn.ts](../../core/chief/acp-turn.ts#L50-L67) 直接调用 `harness.launchSession` 把整轮对话外包给单个外部进程，完全绕开了内部 `AdaptivePlan + HarnessAgentLoop`；
   - 而当外部 ACP 进程试图回调宿主 MCP 工具派发子助手时，[core-server.ts](../../core/mcp/server/core-server.ts#L265-L281) 遇到非 `always_allow` 的策略判定直接 fail-closed 返回 `isError: true, code: 'policy_approval_required'`，既不挂起等待用户批准，也无法拉起子助手。

#### 【缺失与错位清单】
- ❌ **写反** 把 `analyst`（`Fable`）放进 `readonlyHelperSpec.workerRoles` 轮询列表里当限时抓原始切片的工兵用，且用 75% 慢尾超时同步强杀后台深度调研。
- ❌ **缺** 异步后台调研任务单机制（`Opus` 后台长程运行、Run Board 实时汇报进度、完成后异步唤醒 `Fable` 做二阶段分析推演）。
- ❌ **缺** 受控只读沙箱脚本执行器（Read-Only Sandbox Script / SQL Runner）用于 `Opus` 本地过滤海量数据。
- ❌ **写反** `core-server.ts` 对外部 ACP 调用派兵工具直接 fail-closed 报错，缺少挂起审批与回调恢复通道。

#### 【导致的整体架构问题】
用户完全体会不到「我在跟 `Fable` 推演方案，同时派 `Opus` 出去翻遍资料库和网页，再让 `Codex` 去改代码」的智囊团分工体感；所有助手表现得像几个被短超时掐着脖子的同质搜索框。

---

### 3.4 问题四（Code 场景应用层）：左栏点击工作树直接退化跳入单次聊天流，缺失三区研发工作台

#### 【理想目标态：应该是什么样】
遵循「**左边一个持久工作树 Session，右边是专属 Code App（绝不是普通对话流）**」的同构原则，点击任意 `worktree` 会话时，右侧应打开完整的**三区研发专项工作台**：
1. **左主区（思考与指挥席）**：与前台常驻分析/架构助手（如 `Fable`）的方案推演区及多助手调度 Omnibar（随时可独立向后台追加派发 `@Opus 查某模块` 或 `@Codex 修某测试`，无需受前台是否正在运行限制）。
2. **右上区（星环作战室 / Ring Live Board）**：实时显示当前工作树下所有并行助手（`Opus` 调研进度、`Codex` 改码进度、独立验证器状态）、点对点交接记录与耗时/Token 仪表。
3. **右下区（Git 工程交付与检查点台）**：实时多文件 Git Worktree Diff 审阅器、隐藏 Git 检查点一键回滚（Checkpoint Rollback）、宿主 `HOST_FACTS` 独立测试重跑回执（绿灯/红灯日志），以及一键 Commit / 创建或更新 GitHub PR 操作栏。

#### 【代码现状：现在实际是什么样】
1. **路由层直接劫持跳转到单次执行聊天流**：
   - 在 [workspace-ui.js](../../clients/supamec-web/public/workspace-ui.js#L113-L116) 中：
     ```js
     const foreground = session?.kind === 'worktree' && session.executions?.filter(s => !s.parentSessionId)
       .reduce((a, b) => (!a || b.updatedAt > a.updatedAt ? b : a), null)
     if (foreground) return go('session:' + foreground.id)
     ```
   - 只要该工作树有过任何一次顶层运行记录，点击左侧工作树条目会**直接跳过工作树应用页，强制跳进 `session:<executionId>` 单次 Agent 执行的纯文本对话流**！
2. **即便在空工作树下进入 `worktreePage`，也只是极简运行列表且后台派工被锁死**：
   - [worktree-ui.js](../../clients/supamec-web/public/worktree-ui.js#L47-L64) 仅渲染 `Active Runs` 和 `History` 两个简单按钮列表，**没有任何实时 Git Diff 视图、没有检查点回滚控件、没有宿主独立测试回执面板、也没有一键提 PR 闭环**；
   - 第 `51-55` 行与第 `62` 行还规定 `canDelegate` 必须当前恰好有一个 `active` 的前台顶层会话正在运行，否则下拉框里的「作为后台助手派发（`tree_as_background`）」直接 `disabled` 禁用！

#### 【缺失与错位清单】
- ❌ **写反** `workspace-ui.js:114-116` 把「打开工作树 App」劫持成了「跳转到最新一条单次执行聊天记录」。
- ❌ **写反** `worktree-ui.js:51-62` 要求前台必须正在忙，才允许派后台助手，违背了随时派助手出去干活的直觉。
- ❌ **缺** 工作树级 Git Diff / 文件变更树 API 与右侧内置 Diff 审阅面板、Git 检查点回滚按钮、`HOST_FACTS` 验证报告卡片。

#### 【导致的整体架构问题】
Code 场景在体感上退化成了传统聊天客户端的「历史对话列表」，底层做好的 Git Worktree 隔离与 `HOST_FACTS` 独立测试验证在界面上完全隐形。

---

### 3.5 问题五（同构场景扩展宿主层）：`AppMarket` 与 `ScenarioLoader` 双轨死锁，堵死炒股/休闲等真实场景接入

#### 【理想目标态：应该是什么样】
只有**唯一一套同构场景宿主 `ScenarioHost`（`supamec.scenario.v1`）**，任何工作、Code、炒股盯盘、休闲阅读/播客/球赛追踪场景都以完全相同的契约接入：
1. 安装启用后，自动在左栏生成对应的持久 `SessionRecord`；
2. 右侧渲染该场景专属界面——既支持内置高性能原生模板（`builtin:table / board / canvas / page` 真正实现各自布局），也支持基于 **MCP Apps 标准（`ui://` 沙箱 iframe + JSON-RPC 双向桥）** 的丰富自定义交互界面（如 K 线盘口、持仓风控面板、休闲书影音画廊）；
3. 采用 **T0–T4 渐进式权限授予（Capability Grants）**：允许 `ui://` 沙箱应用同时声明所需订阅的实时 `Source` 流、所需调用的沙箱化 MCP 工具与技能，以及需要通过 `OutboundGate` 审批执行的真实外部动作（如券商条件单确认、写入自选列表、发送交易复盘提醒）。

#### 【代码现状：现在实际是什么样】
当前扩展系统分裂为**两套完全互斥、两边都拼不出完整应用的加载器**：

| 维度 | 轨道 A：`AppMarket`（`core/extensions/app-market.ts`） | 轨道 B：`ScenarioLoader`（`packs/scenario-loader.ts`） |
|---|---|---|
| **能否出现在左栏会话列表？** | **能**（通过 [providers.ts](../../core/sessions/providers.ts#L81) `applicationSeeds` 注入） | **不能**（未接入 `sessionDirectory()`，左栏完全不可见） |
| **能否拥有自定义 `ui://` 右侧应用界面？** | **能**（支持 `trust: 'sandboxed-ui'`） | **不能**（`packs/` 走 `declarative` 或 `trusted-worker`，[scenario-manifest.ts](../../core/extensions/scenario-manifest.ts#L111) 禁止非 `sandboxed-ui` 声明 `ui://`） |
| **能否使用 MCP 工具与 Skills？** | **完全禁止**（[scenario-manifest.ts](../../core/extensions/scenario-manifest.ts#L120) 与 `#L151-L152` 硬锁 `!m.tools.mcp.length && !m.skills.length`） | **能**（最多 1 个 MCP Server 或本地 Worker） |
| **能否读取已连接的实时 Source 或自带 Source？** | **完全禁止**（`#L152` 硬锁 `!m.sources.reads.length && !m.sources.brings.length`，只能走 `>=10s` 孤立轮询） | **能** |
| **能否执行真实外部动作？** | **完全禁止**（`#L150` 硬锁 `m.actions.every(a => a.delivery === 'simulation')`，只能跑模拟演练！） | **能**（`delivery: 'source'`） |

此外，即便场景选用了 `builtin:board`、`builtin:table`、`builtin:page` 等内置 Surface，前端 `workspace-ui.js` 也没有为它们编写对应的看板/表格/专页渲染器，而是全部回退成普通 `feedPage` 消息流。

#### 【缺失与错位清单】
- ❌ **写反** 用「按信任枚举一刀切阉割功能」代替了「UI 沙箱与工具/数据源权限独立授权」：有 `ui://` 界面的包没工具、没实时流、只能 `simulation`；有工具和真实动作的包没 `ui://` 界面、进不了左栏会话目录。
- ❌ **缺** 合并后的单一 `ScenarioHost` + T0–T4 权限清单授予机制 + `ui://` 与宿主实时状态流（`state_delta`）及 `OutboundGate` 的双向 RPC 桥。
- ❌ **缺** `builtin:board / table / page` 的真实前端渲染组件，以及至少一个端到端接真数据的标杆第三方场景包（如实时行情盯盘与异动复盘 App）。

#### 【导致的整体架构问题】
「任何场景（工作/Code/炒股/休闲）都能同构接进来，左边一条会话、右边一个真 App」这一核心产品愿景在架构层被双轨 Schema 直接锁死，目前只能跑静态演示玩具（如 `paper-desk` 模拟包）。

---

### 3.6 问题六（主动数字分身层）：纯被动触发、群聊未 `@` 一刀切失聪、日常消息过度降级 `ask` 与漏报失明

#### 【理想目标态：应该是什么样】
1. **双向全天候主动数字分身**：
   - **入站智能代答（Inbound）**：私聊按关系亲密度与主动档位拟稿或带 60s 撤回自动回复；群聊即便**未被显式 `@`**，只要语义命中主人的职责边界、排期承诺或高频关注话题，也能自动进入 `suggest` 通道在右侧备好拟回草稿或提醒。
   - **出站主动发起（Proactive Outbound）**：当「等对方回复（`waiting_other`）」事项逾越 SLA、会议前需确认议程、或行情/项目状态触发关键节点时，由持久化定时器**主动在该联系人/群会话右侧生成对外催办或跟进草稿**（在 `auto_undo` 档位下进入倒计时发送，在 `ask/suggest` 档位下点一下即可发出），并支持显式 `stop_conditions`（对方已回、事项已结单立即自动撤单）。
2. **精准的风险降级而非草木皆兵**：区分「纯元数据预览/常规引用主人的话」与「跨信任域外部注入载荷」，避免把 80% 的日常正常 IM 聊天误判为不可信攻击而废掉自动代答档位。
3. **统一的浮动效用阈值 + 漏报（Missed-Need）自愈闭环**：
   - 合并注意力评估引擎，采用期望效用浮动阈值：
     $$P^* = \frac{C_{FP}}{B + C_{FP} + C_{FN}}$$
     随用户当前心流状态（全屏编码/开会 vs 空闲浏览）动态抬升或降低打扰门槛；
   - **同时采集误报（FP：用户点忽略/撤回）与漏报（FN / Missed-Need：分身保持沉默，但用户随后自己手动回复或主动发起了某动作）**，在夜间自动校准该联系人和场景的分身积极度与文风偏好。

#### 【代码现状：现在实际是什么样】
1. **纯被动入站触发，出站催办只问主人不拟外发稿**：
   - 分身逻辑只在 [inbound.ts](../../core/sessions/inbound.ts#L44-L46) 收到 `row.kind === 'message.created'` 时被动执行；
   - 定时巡检 [reading-checkin.ts](../../core/proactivity/reading-checkin.ts#L50-L54) 扫到逾期未结事项时，硬编码指令 `propose one short question for the owner... Use ask_user`，只会反过来追问主人一句话，**不会主动在对应联系人的会话里备好对外催办草稿**（前端 `conversation-ui.js` 的等待列表仍需主人自己点按钮触发生成）。
2. **群聊未 `@` 一刀切直接 `return`**：
   - [inbound.ts](../../core/sessions/inbound.ts#L68) 写死了：
     ```ts
     if (seed.kind === 'group' && !sourceMentions.includes(member)) return
     ```
   - 哪怕群里有人直接问「SupaMec 这个版本什么时候发？谁负责跟进？」，只要没敲 `@` 符号，数字分身就 100% 装聋作哑，连一条 `suggest` 草稿都不会准备。
3. **`typedBySender` 判定过严导致日常聊天大面积被迫降级为人工 `ask`**：
   - [inbound.ts](../../core/sessions/inbound.ts#L34-L37) 与第 `113-115` 行规定：只要当前消息、未读区间（`span`）或被回复的父消息（`parents`）里含有**任何非纯手打文本块（例如微信/飞书最常见的引用回复、自动生成的 URL 链接预览卡片、表情图/截图、或对方修正了一个错别字 `edit`）**，`typedBySender` 就返回 `false`，进而将 `untrustedInput` 置为 `true`；
   - 一旦 `untrustedInput === true`，`OutboundGate` 就会强制剥夺用户设好的 `auto_undo` / `silent_auto` 自主权，一律降级为必须人工点击确认的 `ask`。现实 IM 中带引用或链接卡片的消息占绝大多数，导致自动分身在真实场景下几乎无法自动运转。
4. **两套主动引擎脱节且对「漏报（Missed-Need）」完全失明**：
   - `core/proactivity/attention.ts`（贝叶斯打分引擎，支持 `dismissed/acted` 计数）与新写的 `core/reading` / `inbound.ts` 各自为政；且全仓只记录了「打扰被拒（FP）」，**完全没有监听「分身沉默后主人自己动手回复了（Missed-Need / FN）」的负反馈信号**，导致分身只会越学越沉默、永远学不会「这件事其实该替我接话」。

#### 【缺失与错位清单】
- ❌ **缺** 由 `Durable Timer / SLA 逾期 / 状态跳变` 主动触发的**出站跟进草稿生成器（Proactive Outbound Follow-up Stager）**及显式 `stop_conditions` 契约。
- ❌ **写反** `inbound.ts:68` 对未 `@` 群消息一刀切 `return`，堵死了高相关群聊话题进入 `suggest` 辅佐通道的可能。
- ❌ **写反** `typedBySender` 把常规引用消息与链接卡片一概视同高危注入并强制降级，缺少细粒度内容块风险分级。
- ❌ **缺** `AttentionEngine` 与会话分身的统一打通，以及基于「分身沉默 → 主人手动出手」的 **Missed-Need 在线校准与改稿偏好提炼（Draft-Edit Diff Learning）**。

#### 【导致的整体架构问题】
数字分身退化成了「只有在别人纯文字单聊或显式 `@我` 时才偶尔弹个待确认草稿的被动回复框」，距离「替我盯场、懂分寸主动开口、越用越像我」的数字分身差距显著。

---

### 3.7 问题七（知识摄取与深度问答层）：`PageIndex` 目录树悬空，`/api/brain/ask` 零大模型介入、仅做 28 行关键词截句

#### 【理想目标态：应该是什么样】
当主人把本地文件夹、架构文档库、研报或外部资料摄取进大脑并提问时：
1. **双路混合指针定位（确定性章节树 + 轻量本机语义向量 + CJK FTS5）**：
   - 利用已有的 `PageIndex` 文档章节树（ToC）做结构化定位；
   - 结合本机零配置轻量语义向量（如 macOS 原生 `NLEmbedding` 或 `sqlite-vec`，仓库前期实测可达 `220 msgs/s`）与 CJK FTS5 解决跨语言、同义词与概念级召回（如问「缓存击穿」能召回写着「Prefix漂移重算」的段落）。
2. **Agentic 多跳导航与大模型带引文综合推理**：
   - 对简单事实直查快速合成；对复杂跨文档问题，由推理模型沿着 `PageIndex` 目录树主动展开对应章节原文（`readExcerpt`），跨多篇文档对比、归纳、推理后生成结构化解答，每一条论断附带精确可点击核验的 `[doc:startLine-endLine @ revision]` 引文坐标。

#### 【代码现状：现在实际是什么样】
1. **大脑问答接口 `/api/brain/ask` 完全没有调用任何大模型**：
   - [brain.ts](../../core/api/routes/brain.ts#L95-L103) 在收到用户向大脑提问时，仅仅执行了 FTS 关键词搜索拿前 10 段，然后直接返回纯规则函数 `answerFromDocuments(query, passages)` 的结果：
     ```ts
     const passages = router.searchDocuments(owner, scope, query, 10)
     reply(res, askDocuments, answerFromDocuments(query, passages))
     ```
2. **`answerFromDocuments` 只是一个 28 行的分词重叠数数截句器**：
   - 打开 [document-answer.ts](../../core/knowledge/document-answer.ts#L27-L55)，其全部逻辑就是把问题分词、去停用词，在候选段落里按句号切开，数哪一句话包含相同的词最多（`terms.filter(term => lineWords.has(term)).length`），然后**原样返回那单独一句话（`best.sentence`）**！
   - 第 `30` 行与第 `36` 行虽然预留了 `vectorMatch?: boolean` 参数分支，但上游 `searchDocuments` 根本没有接入向量索引，`vectorMatch` 永远为空；已经写好的 [page-index.ts](../../core/knowledge/memory/page-index.ts) 章节树也没有接入大脑文档问答链路。

#### 【缺失与错位清单】
- ❌ **缺** `/api/brain/ask` 的大模型带引文阅读与多段综合推理层（Grounded LLM Synthesis & Agentic `PageIndex` Tree Navigation）。
- ❌ **缺** 本机轻量语义向量索引（`sqlite-vec` / `NLEmbedding`）在 `scoped-documents` 与记忆路由中的实际接线。

#### 【导致的整体架构问题】
大脑界面上的「知识问答」目前实质上只是一个关键词匹配单句摘抄器，完全无法回答「对比两份设计文档的冲突点」「总结这套代码库的认证流程」等任何需要跨句理解与推理的真问题。

---

### 3.8 问题八（长期记忆架构、语境完整性与 RSI 自进化层）：开环碎片硬塞、缺跨会话 `L2` 因果窗读取、缺群间受众隔离与双学习引擎割裂

#### 【理想目标态：应该是什么样】
1. **严格的 `L0 / L1 / L2` 指针优先三层记忆（Pointer-First Memory Hierarchy）**：
   - **`L0` 热驻留核心画像（`< 2KB`）**：主人的核心身份、当前高优目标、红线偏好与沟通风格。仅由夜间睡眠期任务原子更新，日间冻结在静态前缀中（0 检索延迟、100% 命中 KV-Cache）。
   - **`L1` 导航与关系索引层（只存指针与结构化事实，不存大段水文摘要）**：双时态 `kb_claims` + `CSR PPR` 实体关系图谱 + `PageIndex` 目录树 + 语义向量指针；每条索引**必须指向 `L2` 的精确原始坐标 `(source, stream_id, event_seq_range)`**。
   - **`L2` 不可变原始事件账本与跨会话因果切片工具**：所有原始会话与事件按严格时序落盘；为 Agent 提供只读 FD 隔离的跨会话检索与切片展开工具 `brain_slice_read(stream_id, center_seq, ±window)`——**先用全文/向量/图谱定位锚点 `seq`，再一把拉出前后 15 条完整原始对话还原真实前因后果**，彻底杜绝碎片化摘要丢细节与幻觉脑补。
2. **语境完整性（Contextual Integrity）受众交集 SQL 视图**：
   - 不仅区分粗粒度的 `Work` vs `Private (L4)` 两颗脑，还在 `Work` 脑内部落实 Nissenbaum 五元组 `(主体, 发送者, 接收受众, 信息类型, 传播规范)`：当分身在「客户外部协作群 B」拟稿或回答时，底层 SQL 查询自动强制附加 `visible_to(current_audience)` 受众交集过滤视图，**物理阻断把「内部高管群 A」的底价或未公开排期泄密到「外部群 B」**。
3. **统一的睡眠期自进化引擎（Sleep-Time Compute & Verified RSI）**：
   - 废除两套并行的学习系统，统一收敛到带 SPRT 统计验证门的单一自进化管线；
   - 夜间空闲期不再重写低价值散文摘要，而是专注做三件高收益进化：
     1. 提炼更新 `<2KB` 的 `L0` 主人简报与时态事实冲突消解；
     2. **分身行为进化**：对比「分身原草稿 vs 主人实际改稿发出的最终文本（Edit Diff）」以及日间收集的「漏报（Missed-Need）事件」，自动更新对应联系人/群组的沟通偏好与触发阈值；
     3. **程序性技能蒸馏**：从当日通过 `HOST_FACTS` 验证的高分编码/调研轨迹中，提炼可复用的 `SKILL.md` 与工具路由策略，经历史回放集 SPRT 检验为正收益后晋升写入 `~/.agents/skills`。

#### 【代码现状：现在实际是什么样】
1. **开环预塞 Top-4 片段，缺少跨会话 `L2` 原始上下文切片觅食工具**：
   - [context-assembler.ts](../../core/chief/context-assembler.ts#L601-L634) 在每轮对话开始前盲搜 `limit: 4` 条 `240~280` 字的截断片段塞入 System Prompt；
   - 现有的 `lcm_expand` 只能展开**当前单次 Harness 运行内部**被折叠的工具输出，Agent **没有跨会话、跨聊天流的 `L2` 原始事件前后因果窗读取工具**。
2. **`Work` 脑内部缺少跨群组受众隔离（Intra-Work Audience Leakage Risk）**：
   - 当前权限检查只拦 `private (L4)` 向 `external` 泄漏（见 [context-assembler.ts](../../core/chief/context-assembler.ts#L560) `if (caller === 'external' && hit.brain === 'private') return`）；所有工作群、私聊客户、内部管理层讨论只要同属 `work` 脑，在检索层就彼此打通，存在跨群受众串味风险。
3. **夜间 `dream.ts` 仍在做散文页面摘要重写，且两套学习系统割裂**：
   - `core/knowledge/dream.ts` 夜间整合仍以重写 Markdown 摘要页为主（不仅烧 Token，二次摘要还会磨损原始精确数字与承诺原话）；
   - 代码中同时存在旧版 `core/knowledge/evolution/service.ts`（基于关键词匹配的 `OwnerEvolutionRules`）与新版 `core/learning/service.ts`（带 SPRT 回放门的决策升级引擎）；且据 [VERIFIED-TRANSFER.md](../../docs/VERIFIED-TRANSFER.md#L32-L42) 记录，新版学习门目前仅在极窄的离散枚举路由开关上跑通了基准测试，尚未接通真实分身改稿与技能蒸馏闭环。

#### 【缺失与错位清单】
- ❌ **缺** 严格的 `L0 (<2KB 静态热驻留) -> L1 (纯指针与结构化事实) -> L2 (不可变原始账本)` 分层契约。
- ❌ **缺** 跨会话/跨事件流的原始因果窗展开工具 `brain_slice_read(stream, seq, window)` 与独立只读 SQLite FD 物理保障。
- ❌ **缺** `Work` 脑内部的受众交集 SQL 视图（`visible_to(audience)`），防范工作脑内部跨群信息越界。
- ❌ **缺** `EvolutionService` 与 `LearningService` 的合并收口，以及针对「主人改稿 Diff + 分身漏报信号 + 已验证成功轨迹技能蒸馏」的睡眠期 RSI 闭环。

#### 【导致的整体架构问题】
记忆系统停留在「静态碎片提示词注入」，既破坏缓存又丢上下文因果；同时自进化（RSI）虽然修好了严谨的统计晋升闸门，却缺少来自真实日常交互（改稿、漏报、跨源深挖轨迹）的高价值燃料输入。

---

## 4. 真机运行与工程健康度缺口（`⚠️`）

除上述八大架构设计断层外，当前分支在落地运行层面还存在两个必须最先清零的工程现实缺口：

1. **零 `~/.mec` 真机破冰运行**：
   - 如 [09-connect-and-usage.md](./09-connect-and-usage.md#L422-L423) 所记录，当前机器上尚未初始化 `~/.mec` 生产目录，真实安装的外部 CLI（`codex` / `claude`）与真实日常高频数据源尚未跑过哪怕一整天的真实个人工作流闭环，大量边界仅在单测 Mock 下验证。
2. **4 个遗留核心测试套件处于失败状态**：
   - 当前 `HEAD`（`41efadb`）提交说明已记录 `acp-adapter`、`person-identity`、`vectorless5-memory`、`arch-invariants` 四个测试文件尚未修复对齐，架构不变量守卫本身处于红灯状态，需在第一阶段优先清零转绿。

---

## 5. 全模块现状 vs 2026 前沿基准对照汇总表

| 架构分层 | 子系统模块 | 现状评分 | 目标评分 | 核心问题一句话定位 |
|---|---|---:|---:|---|
| **L1 接入与感知** | 统一事件源协议（Source Envelope） | **5.5 / 10** | **9.5 / 10** | 3.5 套输入协议并存，`observation.v1` 硬锁 `>=10s` 轮询，缺 `impulse/stream/state_delta` 三态与 `>8KB blobs` 卸载。 |
| **L1 接入与感知** | 零税入库与分级唤醒漏斗 | **5.0 / 10** | **9.5 / 10** | `core/reading` 对每条非静音群消息跑写时 LLM `judge+digest`，实测 `7.37×` Token 写入税；缺高频流 `0-Token` 状态折叠旁路。 |
| **L3A 编排内核** | 持久化执行循环与独立验证（`HOST_FACTS`） | **8.8 / 10** | **9.5 / 10** | **核心长板**：WAL 工具检查点与宿主异体重跑验证扎实；仅需放开 `8` 步 / `64k` 短视硬上限。 |
| **L3A 编排内核** | Prefix KV-Cache 保持与上下文生命周期 | **4.5 / 10** | **9.5 / 10** | `ContextAssembler` 动态尾巴进 System Prompt + `LCM` 每步滑动窗口原地改历史，双重每轮击穿 KV-Cache。 |
| **L3A 编排内核** | `Fable / Opus / Codex` 异构智囊星环 | **5.2 / 10** | **9.5 / 10** | 270 行正则路由、把 `Fable` 当抓切片工兵同步限时强杀、禁只读沙箱脚本过滤管道、ACP 调 MCP 派兵直接报错。 |
| **L5 交互界面** | Code 场景专属三区研发工作台 | **5.5 / 10** | **9.5 / 10** | 点击活跃工作树被 `workspace-ui.js:116` 直接劫持跳进单次聊天流；缺实时 Diff、回滚、验证回执与随时派后台助手能力。 |
| **L4 场景宿主** | 同构场景扩展宿主（工作/Code/炒股/休闲） | **4.5 / 10** | **9.5 / 10** | `AppMarket`（有 UI、禁工具、仅 `simulation`）与 `ScenarioLoader`（有工具、禁 UI、不进左栏）双轨互斥死锁。 |
| **L3B 数字分身** | 双向主动数字分身与效用门禁 | **5.5 / 10** | **9.5 / 10** | 纯被动入站触发、群未 `@` 一刀切禁言、带引用/链接卡片即降级人工 `ask`、两套注意力模型脱节、无漏报自愈。 |
| **L3B 数字分身** | 出站安全总闸（`OutboundGate` + 60s 撤回） | **8.8 / 10** | **9.5 / 10** | **核心长板**：五档主动条、60 秒可见撤回窗、全局 `Stop` 与防互聊死循环完备；补齐细粒度块信任分级与 `stop_conditions` 即可。 |
| **L2 主权大脑** | 知识库摄取与深度带引文问答 | **4.0 / 10** | **9.5 / 10** | `/api/brain/ask` 完全未接大模型，仅靠 28 行关键词重叠截单句；`PageIndex` 目录树悬空，本机轻量语义向量未接线。 |
| **L2 主权大脑** | `L0/L1/L2` 指针分层记忆与跨会话觅食 | **6.5 / 10** | **9.5 / 10** | 双时态 Claims 与 PPR 图谱底座优秀，但仍靠开环硬塞 Top-4 碎片，缺 `<2KB L0` 冻结层与跨会话 `L2` 原始因果窗切片工具。 |
| **L2 主权大脑** | 语境完整性与隐私安全边界 | **8.5 / 10** | **9.5 / 10** | Work/Private 物理隔离、污点追踪与 Keychain 达标；唯缺 `Work` 脑内部的跨群组受众交集 SQL 视图（`visible_to`）。 |
| **L2 主权大脑** | 睡眠期计算与验证型自进化（RSI） | **6.0 / 10** | **9.2 / 10** | SPRT 晋升门与 `~/.agents/skills` 共享层已就绪，但新旧两套学习系统割裂，缺主人改稿 Diff、漏报校准与成功轨迹蒸馏燃料。 |
| **工程健康度** | 真机运行闭环与架构不变量测试 | **4.0 / 10** | **9.5 / 10** | 尚无 `~/.mec` 真机日常运行验证，且存在 4 个已知失败核心测试集待修复。 |

---

## 6. 已对齐的自底向上五阶段重构主序

为彻底解决上述整体架构断层，同时完整复用第 2 节中的五大底座护城河，后续实现严格按以下自底向上依赖顺序推进（每一阶段交付均可独立验收并在真机 `~/.mec` 上实跑）：

1. **阶段一：真机底座破冰与 Prefix KV-Cache 止血**
   - 清零 4 个遗留失败测试集，跑通 `~/.mec` 真机启动与真实模型/CLI（API 直连及 Codex / Claude 订阅运行时）供给；
   - 彻底剥离 `ContextAssembler` 动态尾巴出 System Prompt，将 `LCM` 改为 75% 高水位分块冻结，放开后台长程步数预算，先让多轮执行快且省。
2. **阶段二：统一三态 `Source` 事件源协议与 \$0 写入税感知漏斗**
   - 收口 3.5 套输入契约为单一三态 `SourceEnvelope`（`impulse / stream / state_delta`），落地 `>8KB blobs` 卸载表；
   - 砍掉群聊逐条写时 LLM 税，建立高频 `state_delta` 零 Token 状态折叠直推 UI 旁路与群聊高信息锚点/熵增批处理漏斗。
3. **阶段三：指针优先 `L0/L1/L2` 主权大脑、`PageIndex` 深度问答、受众隔离视图与睡眠期 RSI**
   - 落地 `<2KB L0` 静态画像、跨会话 `L2` 原始因果窗切片工具 `brain_slice_read` 与本机轻量语义向量指针；
   - 重写 `/api/brain/ask` 为 `PageIndex` 目录导航 + 大模型带引文综合推理；补齐 `Work` 脑内受众交集 SQL 视图；合并双学习引擎并接入睡眠期 RSI。
4. **阶段四：`Fable / Opus / Codex` 异构智囊星环、沙箱脚本觅食管道与三区 Code 专项工作台**
   - 废除扁平同质切片与同步慢尾强杀，确立 `Fable`（主思考推演）↔ `Opus`（带只读沙箱脚本过滤的异步深挖侦察）↔ `Codex`（隔离工作树执行 + `HOST_FACTS` 验证）异构星环，打通 ACP 挂起审批派兵桥；
   - 修复点击工作树跳单次聊天流的路由劫持，交付真正的三区 Code 专项工作台（左思考指挥、右上星环看板、右下 Git Diff/检查点回滚/验证回执/提 PR）。
5. **阶段五：单一 `ScenarioHost` 同构场景宿主（接入真实炒股/休闲 App）与双向主动数字分身**
   - 合并 `AppMarket` 与 `ScenarioLoader` 为单一 T0–T4 权限模型 `ScenarioHost`，打通 `ui://` 沙箱界面 + 实时 `state_delta` 数据源 + MCP 工具 + `OutboundGate` 真实动作闭环，交付端到端真实数据标杆场景 App；
   - 升级数字分身为「入站智能代答（含高相关未 `@` 群聊 `suggest` 与细粒度块信任判定）+ 出站 SLA 逾期/状态触发主动拟稿催办 + 浮动效用阈值 + 漏报（Missed-Need）与改稿在线自愈」。
