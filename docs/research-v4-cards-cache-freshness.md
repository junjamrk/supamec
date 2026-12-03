# AIU-SPY v4 深度一手调研报告：图片缓存链路 × 飞书卡片 AST 渲染 × 会话数字角标 × 自主权档位回弹 × 上下文新鲜度与对话收敛状态机

> **调研日期**：2026-12-03  
> **调研范围**：针对用户实测反馈的 5 项核心体验与认知缺陷，逐行追踪 `/Users/bytedance/Documents/aiu-spy` 仓库源码、`node_modules/` 已安装一等依赖（`@byted/lark-chat-ops@0.3.0`、`@larksuiteoapi/node-sdk`）及外部一手规范（飞书开放平台 Card JSON 1.0/2.0 规范、`@larksuite/openclaw-lark`、`foxzool/open-lark`、`cv-cat/LarkAgentX`、GBrain、Zep/Graphiti、Hindsight、Linear Triage）。  
> **标记约定**：凡带仓库 `file:line` 或一手规范出处的陈述均为**【事实】**；根因综合判断标为**【推断】**；落地方案标为**【设计】**。

---

## 〇、Executive Summary（五合一结论速览）

| # | 用户反馈原话 | 核心一手根因（Primary-Source Root Cause） | 推荐架构修复要点 |
|---|---|---|---|
| **1** | **图片没有缓存，每次进来实时加载** | **四层叠加失效**：① 前端 `useSessionView.ts:133-194` 跨路由无内存视图缓存，且 `InlineChatImage`（`ImageLightbox.tsx:71-125`）每次挂载硬编码初始 `status = 'loading'` + `useEffect` 重置，不检查 `imgRef.complete`，同时将 `<img loading="lazy">` 塞进 `1×1` 的 `sr-only` 容器内，导致即使浏览器内存命中也必闪脉冲骨架屏甚至卡在懒加载观察器；② `?msgId=om_...` 查询串在加载态与富化态之间跳变（`http-handler.ts:966-974` vs `clues-engine.ts:145`），击穿 `<img key={src}>` 与 URL 缓存键，且丢弃 `lark-chat-ops` 纯数字 `msgId`；③ `sw.js:26` 对 `/api/*` 一刀切放行，零 `CacheStorage` 命中；`http-handler.ts:1285` 缺少 `immutable` 与 `ETag`/`304`，`GhostLarkWindow.swift:280` 以 `.reloadIgnoringLocalCacheData` 启动；④ 后端按需下载无进程内 LRU、无 Singleflight 并发合并、无负向 TTL 缓存，且 `http-handler.ts:1771` 误拿内部主键 `m.id` 对比飞书 `anchorMsgId`（应为 `m.ext_id`）触发额外阻塞与二次刷新。 | 统一无查询串不可变 URL `/api/v1/feishu/image/:imageKey`；服务端返回 `Cache-Control: public, max-age=31536000, immutable` + `ETag: "<imageKey>"`（支持 `304`）+ 内存热缓存 + Singleflight 合并；`sw.js` 为 `/api/v1/feishu/image/*` 启用 Cache-First；`InlineChatImage` 同步检测 `img.complete && naturalWidth > 0` 并移除 `sr-only` + `loading="lazy"` 死锁；`useSessionView` 增加 Stale-While-Revalidate 会话缓存。 |
| **2** | **飞书卡片渲染的 meta 数据看看能不能渲染出来，参考 openlark 等实现** | **三路入站均未将卡片 AST 与展示/提示词解耦**：① 主通道 `@byted/lark-chat-ops`（`personal.py:42-43` → `lark-chat-ops.ts:456,586,1208`）原样透传 `larkx` 解码客户端 Protobuf `CardContent` 拼出的 `[卡片] <title> {"body":{"elements":[...]}}` 原始 JSON 字符串；② `feishu.ts:648-662`（`extractLarkMessageText`）对 Card JSON 2.0（无顶层 `p.title`）原样返回整段 JSON；③ 前端 `ChatBubbleItem.tsx:439,624` 无卡片渲染器，直接把数百行 JSON 当纯文本渲染，而后端把含 `originTag:"lark_md"`、`androidURL/iosURL/pcURL`、`element_id` 的原始 JSON 直接喂给大模型浪费 85%~95% Token。同时发现 `@larksuiteoapi/node-sdk` 内置 `walkCard`（`es/index.js:106244-106313`）在遇到 Protobuf 嵌套 `markdown.elements`、`table.rows`、`img_key` 及按钮 `behaviors.open_url` 多端链接时会漏读。 | 借鉴 `@larksuite/openclaw-lark` IR + `foxzool/open-lark` Card v1/v2 类型树，建立**一次解析、双路投影（Dual Projection）**：① 归一化 `FeishuCardMetaV1` 结构（兼容 JSON 1.0 / 2.0 / `larkx` Protobuf `originTag:"lark_md"` 嵌套节点、`div.fields`、`column_set`、`table`、`note`、`img`、多端按钮 `pcURL \|\| default_url \|\| url`），支持对库内历史 `[卡片] {...}` 消息读时零迁移即时渲染原生卡片组件；② 面向 LLM 与摘要生成 3~8 行高信噪比 Markdown，彻底剥离布局与多端 URL 噪音。 |
| **3** | **与我相关的会话旁边标数字是什么意思，很迷惑** | **本地镜像入库计数冒充未读数，且只增不清、双键翻倍**：① `feishu-sync.ts:1343-1346` 对每条新入库 `peer` 消息（含 `syncRecentChatsFromServer` / `syncSingleChatHistory` 补拉的历史已读消息！）无条件 `unread_count + 1`；② 用户在飞书客户端亲自回复（`isSelf === true`）时未归零 `unread_count`；③ 打开会话视图 `GET /api/v1/sessions/:key`（`http-handler.ts:1751-1827`）**从未调用 `markSessionRead`**；④ `buildCanonicalSessions`（`http-handler.ts:447-450`）将同会话旧 `lark:oc_...` 与新 `lark:<numeric>` 两行的 `unread_count` 直接相加（如 `31 + 31 = 62`），并在 `SidebarRail.tsx:193-195` 用与顶栏「待拍板数」完全相同的薄荷绿胶囊渲染，造成严重语义混淆。 | 对齐 Linear / Slack / Rakazo 分层规范：**薄荷绿/琥珀色数字角标仅代表可行动待办（Open Clues 待拍板数）**；被动镜像的飞书会话移除历史累计数字，改为语义标签（`待拍板 N` / `SOC` / `@我`）+ 轻量圆点（仅标记上次在分身查看后有新动态）；进入会话或检测到本人飞书发言时自动更新 `lastViewedAt` 并归零本地 `unread_count`。 |
| **4** | **切换「托管 auto」到「拟稿」会再弹回来** | **四重回弹机制**：① **Mission 越权覆盖（最直接根因）**：`POST /api/v1/sessions/:key/tier`（`http-handler.ts:1886-1975`）只改写 `scopeKind='session'` 规则，**未关闭或降级 `v1_session_missions`**，紧接着 `AutonomyEngineV1.evaluate`（`autonomy-v1.ts:462-467`：`missionActiveTier ?? matchedRule?.tier`）用活跃 Mission 的 `'auto'` 直接覆盖刚写入的 `'default'`，响应包当场把前端 `setView(res.view)` 弹回 `'auto'`；② **特异性优先级倒挂**：`RULE_SPECIFICITY_RANK`（`types.ts:26-33`）中 `person_category(2)` / `session_category(3)` / `person(4)` 均高于 `session(5)`，且 `buildSessionTrackingView`（无 `senderName`）与 `buildCanonicalSessions`（传 `senderName: displayTitle`）评估入参不一致，220ms 后 SSE `bootstrap` 用 `person` 规则将档位弹回 `'auto'`；③ **前端并发竞态**：`SessionTrackingPage.tsx:221-222` 同帧并发触发未 `await` 的 `handleSetSessionTier` 与 `workspace.refresh()`，且降级时未撤回已在 15s 倒计时中的 `v1_outbound_queue`；④ **全局档位栏**：`useTwinWorkspace.ts:150,860` 未防抖在途 `bootstrap` 覆盖，且修改 `globalInitialTier` 不重算存量活跃线索。 | ① 在 `POST /sessions/:key/tier` 切至 `default`/`strict`/`inherit` 时，同步 `completeMission`（所有 `aliasKeys`）、清理同会话更细粒度的 `session_category` 托管规则并撤回在途 `countdown` 代发队列；② 显式会话手动档位应高于隐式 `person` 规则（或同步清理同 P2P 对手方的冲突自动规则），统一 `evaluate` 入参；③ `SessionTrackingPage.tsx:221` 改为 `await sessionState.handleSetSessionTier(tier)` 后再 `refresh()`；④ 全局档位变更增加乐观锁版本号并同步重算未结线索。 |
| **5** | **分身识别的都是很老的信息（如与 kefuxin 对话不是最新），且对话已看出原因和结论仍当待办** | **三大断层（同步断层 + 双键分裂 + 收敛盲区）**：① **同步断层**：`LarkChatOpsSensor` 仅在进程启动时跑一次 `catchUpMissedHistory(15)`（`lark-chat-ops.ts:1330`），且依赖离线期间不更新的 `larkx` 本地 `chats` 列表；向主分身提问（`chief-service.ts:2176-2197`）或预取点名会话（`chief-tools.ts:680-704`）前**零服务端增量拉取**；② **`oc_` 与数字主键分裂（kefuxin 旧消息直接元凶）**：`http-handler.ts:296-307,600-625` 将线索主键强行归一为旧 `lark:oc_...`，而 `lark-chat-ops` 新消息全部写入 `lark:<numeric>`；`chief-tools.ts:227-295`（`loadFullSessionTranscript`）与 `chief-service.ts:1039-1130` **未合并 `aliasSessionKeys`**，直接按 `lark:oc_...` 查库只读到迁移前的陈旧记录！且 `v1_clues.messages_json` 自创建起冻结，不挂载后续新消息；③ **对话已达成结论仍反复建卡**：P2P 会话无活跃 Mission 时无任何「问题已定位/结论已对齐」检测（`clues-engine.ts:1203` 仅限 `isMissionActive`）；当本人解释完根因、对方回复确认结论（如「原来是这个原因，那按这个结论改」）时，`DeepClueDraftSchema`（`clues-engine.ts:380-388`）**无 `alreadyResolved` 字段**，甚至在模型留空草稿时被 `clues-engine.ts:1452-1456` 兜底逻辑强行塞入 3 个追问选项重新生成 `needs_you` 待办！同时 `EpistemicProbeEngine` 从未接入实时 `spy.db` 消息流（`recordSessionMessage` 零调用），且忽略无引用 P2P 回复。 | ① **JIT 新鲜度屏障**：主分身态势问答与点名会话前，对点名会话及 Top 活跃会话执行带 800ms 预算的增量 `history()` 同步；② **全局会话别名统一层**：抽离共享 `CanonicalSessionResolver`，让 `loadFullSessionTranscript`、`buildChiefSituationalContext`、`CluesEngineV1` 与 `EpistemicProbeEngine` 同时聚合 `lark:oc_...` 与 `lark:<numeric>` 全部消息，并为活跃 Clue 动态拼入 `triggerMsgId` 之后的最新滑动尾部（Sliding Tail）；③ **五态对话认知状态机**：在 `FastClueTriageSchema` 与 `DeepClueDraftSchema` 引入显式 `discourseState`（`open_question → investigating → root_cause_found → conclusion_aligned → resolved_in_chat`），识别双人探讨达成根因与结论后直接自动核销既有 Clue、禁止强塞兜底追问卡。 |

---

## 一、问题 1 深度追踪：图片缓存全链路诊断（`图片没有缓存每次进来实时加载`）

### 1.1 全链路源码逐跳追踪

1. **前端消息文本提取与 URL 构造**
   - [`clues-engine.ts:144-168`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L144-L168)：`buildFeishuImageUrl(imageKey, msgId)` 仅当 `msgId?.startsWith('om_')` 时拼接 `?msgId=om_...`，否则返回 `/api/v1/feishu/image/<imageKey>`。在 `@byted/lark-chat-ops` 单源实时流模式下，所有消息 ID 均为纯数字字符串（如 `7489123456789012345`，见 [`lark-chat-ops.ts:338-343`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L338-L343)），因此 Clue 快照中的 `imageUrls` **不带 `?msgId=`**。
   - [`http-handler.ts:966-984`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L966-L984)：当用户进入会话触发 `GET /api/v1/sessions/:key` 时，`enrichSessionViewWithSpyDb` 调用 `spyDb.findOmMessageIdByImageKey(k)`，若历史表里曾有 `om_...` 记录，则把 URL 改写为 `/api/v1/feishu/image/<imageKey>?msgId=om_...`。
   - [`ImageLightbox.tsx:9-56`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ImageLightbox.tsx#L9-L56) 与 [`ChatBubbleItem.tsx:256-305`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ChatBubbleItem.tsx#L256-L305)：每个气泡调用 `extractInlineImagesAndCleanText`，并以 `key={img.src}` 渲染 `<InlineChatImage>`。注意 [`ImageLightbox.tsx:35`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ImageLightbox.tsx#L35) 正则 `/\[Image:\s*(img_v\d+_[A-Za-z0-9_-]+)\s*\]/gi` 仅匹配带 `v\d+_` 的 key，漏掉了飞书早期无版本号的 `img_ec42...` 格式（而后端 [`clues-engine.ts:131`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L131) 使用 `/^img_(?:v\d+_)?/`），且 [`lark-ws.ts:320`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-ws.ts#L320) 产出的格式是 `[图片:${key}]` 而非 `[Image: ${key}]`。

2. **前端挂载态与 `InlineChatImage` 渲染机制（核心体感根因）**
   - **路由切换零视图缓存**：[`useSessionView.ts:133-137`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L133-L137) 与 [`179-194`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L179-L194) 在每次组件挂载或切换 `sessionKey` 时，都会用 `buildHonestLoadingSessionView` 重置状态并设 `isInitialLoading = true`。对于没有活跃未结 Clue 的普通会话，`matchingClues` 为空，`timelineMessages` 初始为空数组，每次点进会话都必须等待 `GET /api/v1/sessions/:key` 返回后重新挂载整棵消息树。
   - **额外阻塞与二次重绘**：
     - [`http-handler.ts:1765-1774`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1765-L1774) 检查 `anchorAlreadyCached` 时写成了 `opts.spyDb!.listSessionMessages(k, 80).some((m) => m.id === anchorMsgId)`——但 `session_messages.id` 是内部 UUID（如 `smsg_...`），飞书消息 ID 存在 `m.ext_id`！导致带锚点进入会话时误判未缓存，阻塞最多 `900ms`（[`http-handler.ts:1792-1799`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1792-L1799)）。
     - 即便命中本地消息，[`http-handler.ts:1779-1788`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1779-L1788) 后台跑完 `syncSingleChatHistory` 若拉到新消息会广播 `session.bg_history_synced`，触发 SSE 刷新并二次拉取 `getSessionView`。
   - **`InlineChatImage` 必闪骨架屏与 `sr-only` + `loading="lazy"` 陷阱**：
     在 [`ImageLightbox.tsx:71-125`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ImageLightbox.tsx#L71-L125) 中：
     ```tsx
     const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
     useEffect(() => { setStatus('loading'); }, [src]);
     ```
     同时第 98–120 行在 `status === 'loading'` 时渲染 `w-56 h-36 animate-pulse` 的「图片加载中...」占位框，并给包裹 `<img loading="lazy">` 的 `<button>` 加上 `sr-only`（`width: 1px; height: 1px; position: absolute; clip: rect(0,0,0,0)`）。这造成三重问题【事实 + 推断】：
     1. **不读取浏览器内存缓存态**：组件挂载时从未检查 `imgRef.current?.complete && imgRef.current.naturalWidth > 0`，导致即使图片已在 WebKit/Blink 内存解码缓存里，每次进入会话也至少先渲染一帧脉冲占位框。
     2. **同步 `onLoad` 被 `useEffect` 反向覆盖风险**：在缓存命中场景下，DOM 插入瞬间若早于 `useEffect` 触发或竞态触发 `onLoad`，`useEffect(() => setStatus('loading'), [src])` 会把已完成的 `'loaded'` 覆盖回 `'loading'`，而 `onLoad` 不会二次触发。
     3. **`sr-only` 叠加 `loading="lazy"` 推迟发起请求**：在可滚动容器（[`SessionTrackingPage.tsx:407`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/SessionTrackingPage.tsx#L407)）内，处于 `1×1` 绝对定位裁剪态的 `loading="lazy"` 图片必须等待布局与滚动锚点（`useViewportAnchor`）稳定并通过视口相交判定后才真正开始加载。

3. **Service Worker、macOS WKWebView 与 HTTP 缓存头检查**
   - **Service Worker 完全旁路**：[`web-src/public/sw.js:25-28`](file:///Users/bytedance/Documents/aiu-spy/web-src/public/sw.js#L25-L28) 写明 `if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') return;`，且第 36 行仅缓存 `/assets/` 静态构建产物，因此 `/api/v1/feishu/image/:imageKey` 在 Service Worker `CacheStorage` 中命中率为 **0%**。
   - **WKWebView 缓存策略**：macOS 宿主窗口 [`GhostLarkWindow.swift:280`](file:///Users/bytedance/Documents/aiu-spy/mac/Sources/SpyMac/GhostLarkWindow.swift#L280) 使用 `URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)` 加载主文档，并在 `⌘R` 时调用 `reload()`（第 242、635 行）。
   - **HTTP 响应头缺失 `immutable` 与 `ETag`**：[`http-handler.ts:1282-1288`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1282-L1288) 仅设置 `Cache-Control: public, max-age=86400`，未设置 `immutable`，也未设置 `ETag` 或处理 `If-None-Match` → `304 Not Modified`。一旦触发条件验证请求，服务端每次都要走磁盘同步 `readFileSync` 并重传完整字节流。

4. **服务端磁盘持久化与 `@byted/lark-chat-ops` 下载机制**
   - **落盘目录不是 `/tmp`，而是 `<stateDir>/media/`（默认 `~/.aiu-spy/media/<safeKey>.png`）**：
     - [`lark-chat-ops.ts:811-888`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L811-L888)（`downloadImageAttachment`）、[`feishu-sync.ts:469-540`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L469-L540)（`resolveOrDownloadImage`）与 [`chief-service.ts:1194-1220`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L1194-L1220) 均先在 `<stateDir>/media/` 下按 `['png', 'jpg', 'jpeg', 'webp', 'gif']` 查找缓存文件，命中则直接 `readFileSync` 返回，**已落盘成功的图片不会在服务端重复调飞书下载**。
   - **何时发生服务端实时冷下载（甚至反复拉起 Python 子进程）**：
     1. **入站阶段跳过预下载的场景**：
        - 免打扰群常规消息（[`feishu-sync.ts:1311`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L1311)）与被 Tier0 静默拦截的群消息（[`feishu-sync.ts:1240-1260`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L1240-L1260) 直接提前返回，既不调 `downloadMessageImages`，也不写 `session_messages`！）；
        - 单条消息超过 3 张图（[`feishu-sync.ts:823`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L823) `.slice(0, 3)` 截断）；
        - 飞书卡片内嵌图片使用 `"img_key"` 字段而非 `"image_key"`（[`feishu-sync.ts:96`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L96) 仅检查 `obj.image_key`）。
     2. **按需冷下载子进程开销与并发/失败风暴**：
        - `@byted/lark-chat-ops` 的 `client.download`（[`node_modules/@byted/lark-chat-ops/index.js:89-97`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/index.js#L89-L97) → [`runtime.js:13`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/runtime.js#L13) → [`personal.py:53-63`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L53-L63)）**每次调用都会 `spawn` 一个全新的 Python 解释器进程**加载 `larkx.cli` 执行 `lark download --account work <msgId> --out=<destPath> --chat <chatId> --key=<imageKey>`（约 300ms~1.5s）。
        - 若某张历史图片因超出 `channel_ring_buffer`（80 条上限）无法反查 `(numericChatId, numericMsgId)`（[`db.ts:5745-5787`](file:///Users/bytedance/Documents/aiu-spy/engine/src/db.ts#L5745-L5787)），或无权/已过期下载失败，服务端**没有任何负向结果缓存（Negative TTL Cache）**，也**没有同 `imageKey` 的 Singleflight Promise 合并**——导致用户每次点进该会话，都会重新执行全表 `LIKE '%img_...%'` 扫描并尝试拉起外部 CLI 子进程！

### 1.2 【设计】零闪烁四级图片缓存架构

1. **L1 内存解码即显（`InlineChatImage` 零骨架闪烁）**：
   - 绑定 `imgRef = useRef<HTMLImageElement>(null)`，在挂载回调与 `useLayoutEffect` 中若 `imgRef.current?.complete && imgRef.current.naturalWidth > 0` 直接设 `status = 'loaded'`；
   - 移除 `sr-only` 与聊天视口内气泡图片的 `loading="lazy"`（会话视图每次仅切片 24 条消息，图片总数极少，应立即解码并使用 `opacity-0` → `opacity-100` 原位过渡而非 `1×1` 裁剪）。
   - 为 `useSessionView` 增加模块级 `Map<sessionKey, SessionTrackingViewData>` Stale-While-Revalidate 缓存，二次进入会话 **0ms 直出上次消息流**，后台静默合并增量，并修复 [`http-handler.ts:1771`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1771) 为 `m.ext_id === anchorMsgId || m.id === anchorMsgId`。
2. **L2 Canonical URL + Service Worker `CacheStorage`**：
   - 飞书 `imageKey` 天然全局内容寻址不可变，所有组件生成的 `<img src>` 统一收敛为无查询串的 `/api/v1/feishu/image/${encodeURIComponent(imageKey)}`（消除 `?msgId=` 造成的 URL 分裂）；
   - 在 `sw.js` 中对 `url.pathname.startsWith('/api/v1/feishu/image/')` 走独立 `aiu-spy-feishu-media-v1` **Cache-First** 策略（限制上限如 300 张 LRU 淘汰）。
3. **L3 HTTP 强缓存 + `ETag` 协商**：
   - `GET /api/v1/feishu/image/:imageKey` 返回 `Cache-Control: public, max-age=31536000, immutable` 与 `ETag: "${imageKey}"`；收到匹配 `If-None-Match` 时直接 `304 Not Modified`（零磁盘读取、零字节传输）。
4. **L4 服务端内存热缓存 + Singleflight + 持久化 `(image_key → chat_id, msg_id)` 索引**：
   - 在消息入站（含被 Tier0 拦截仅入 Ring Buffer 的消息！）时把 `(image_key, chat_id, message_id)` 写入轻量索引表，彻底告别 `LIKE` 慢查询与 Ring Buffer 淘汰丢键；
   - `downloadImageAttachment` 增加 `inFlightDownloads: Map<string, Promise<...>>` 并发合并、进程内 64MB Buffer LRU 及 60s 失败负缓存。

---

## 二、问题 2 深度追踪：飞书交互卡片（Interactive Card）Meta 解析与渲染

### 2.1 AIU-SPY 现有入站与渲染链路剖析

当前飞书卡片消息进入 AIU-SPY 有三条路径，表现各异且均未结构化：

1. **路径 A（主通道：`@byted/lark-chat-ops` / `larkx` WebSocket 与 `history()`）**：
   - [`node_modules/@byted/lark-chat-ops/personal.py:38-45`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L38-L45) 将 `larkx` 存储层的 `message.get("content")` 作为 `text` 原样输出。
   - `larkx`（上游 `cv-cat/LarkAgentX` 固定提交 `d288ef4df8a42f6286c5506b7185f64430071490`，见 [`install.py:11-12`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/runtime-profile/install.py#L11-L12)）解码飞书桌面/网页私有 Protobuf `CardContent` 后，拼出形如：
     `[卡片] <标题(可选)> {"body":{"elements":[...]}}` 或 `[卡片] {"header":...,"body":{"elements":[...]}}`（亦可见仓库单测样本 [`engine/test/v5-overhaul.test.ts:1454`](file:///Users/bytedance/Documents/aiu-spy/engine/test/v5-overhaul.test.ts#L1454)）。
   - [`lark-chat-ops.ts:456, 586, 676, 1208`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L1208) 未做任何卡片解析，直接将该原始字符串写入 `session_messages.content`、`channel_ring_buffer.content` 及 `v1_clues.messages_json`。
2. **路径 B（`lark-cli` 轮询与引用展开：`feishu.ts`）**：
   - [`engine/src/sensors/feishu.ts:648-662`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu.ts#L648-L662) 中的 `extractLarkMessageText` 只检查顶层 `p.text` 和 `p.title`。对于 Card JSON 1.0 若有顶层 `title` 会**丢弃全部卡片正文**只剩标题；对于 Card JSON 2.0（标题位于 `header.title.content`）则因 `p.title === undefined` 直接返回**整段原始 JSON 字符串**。
3. **路径 C（Bot WS：`lark-ws.ts`）**：
   - 仅 [`engine/src/sensors/lark-ws.ts:205-244`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-ws.ts#L205-L244) 写了简易的 `extractInteractiveCardPreview`，但它最多只拼 3 个片段、截断 200 字，且既不处理 `table`、多端按钮 `open_url`、Protobuf 嵌套 `markdown.elements`，也不被主通道 `lark-chat-ops` 调用。
4. **前端展示与大模型上下文现状**：
   - 前端 [`ChatBubbleItem.tsx:439-441, 623-625`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ChatBubbleItem.tsx#L623-L625) 直接将 `cleanedText` 放入 `<p className="whitespace-pre-wrap">` 渲染，导致聊天气泡里出现大段未格式化的 `{"body":{"elements":[{"tag":"column_set"...}]}}` 原始 JSON。
   - 同时，[`funnel.ts:20-21`](file:///Users/bytedance/Documents/aiu-spy/engine/src/funnel.ts#L20-L21) 与 [`http-handler.ts:461, 1095`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1095) 一刀切地把所有 `^\[卡片\]` 消息标为 `isFoldedNoise: true`（机器人噪音），然而飞书里同事手动转发的工单卡、文档权限申请卡、Codebase MR 评审卡、Oncall/SOC 告警卡都是高价值结构化协作卡片！

### 2.2 外部一手实现对比：`@larksuiteoapi/node-sdk` × `@larksuite/openclaw-lark` × `foxzool/open-lark` × 飞书 Card JSON 2.0 规范

1. **本机已安装官方 SDK `@larksuiteoapi/node-sdk` 的 `convertInteractive` 源码（一手参照）**：
   - 在 [`node_modules/@larksuiteoapi/node-sdk/es/index.js:106244-106335`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@larksuiteoapi/node-sdk/es/index.js#L106244-L106335) 中，官方 SDK 提供了 `walkCard(node)` 递归提取器：遍历 `header.title`、`plain_text` / `lark_md` / `markdown` 的 `content`、`button.text`、`label`、`placeholder`、`options`、`elements`、`fields`、`actions`、`columns`、`body`，去重后按行拼合给 Agent 消费。
   - **官方 `walkCard` 的 4 个实测盲区**（我们必须超越之处）：
     1. **Protobuf `markdown` / `rich_text` 嵌套节点早退丢失**：第 `106265-106268` 行遇到 `tag === 'lark_md' || tag === 'markdown'` 时若 `typeof obj.content === 'string'` 则推入后立即 `return`。但 `larkx` 从飞书客户端 Protobuf 解出的卡片里，节点常带有 `originTag: "lark_md"`（或 `tag: "rich_text"` / `"markdown"`），其正文不在顶层 `obj.content`，而在 `obj.property?.content` 或嵌套子数组 `obj.elements[]`（含 `text`、`a` 链接、`at` 提及、`code`）中——早退会导致整段正文静默丢失！
     2. **Card JSON 2.0 `table` 组件完全漏读**：飞书 Card JSON 2.0 规范定义表格数据位于 `columns: [{ name, display_name }]` 与 `rows: [{ [colName]: cellValue }]`，`walkCard` 未遍历 `rows`，表格内容全部空白。
     3. **按钮与整卡跳转 URL 完全丢弃**：无论是 Card 1.0 的 `button.url` / `button.multi_url`（`{ url, pc_url, ios_url, android_url }`）、Card 2.0 的 `behaviors: [{ type: "open_url", default_url, pc_url, ios_url, android_url }]`，还是客户端 Protobuf 驼峰格式的 `open_url` / `url` 对象 `{ url, pcURL, iosURL, androidURL }` 以及顶层 `card_link`，`walkCard` 只取了按钮文字而丢弃了跳转链接，导致工单 URL / MR URL / 审批链接无法点击也无法被分身读取！
     4. **卡片内图片 `img_key` 未转为可渲染图片资源**：飞书卡片 `tag: "img"` 组件字段名为 `img_key`（部分 v2 为 `image_key`），需统一提取并映射为 `/api/v1/feishu/image/:key`。
2. **`@larksuite/openclaw-lark` 与 `foxzool/open-lark` 的核心架构范式**：
   - **`foxzool/open-lark`**（开源飞书全量类型化 SDK）与**飞书 Card JSON 2.0 官方规范**严格区分三层容器：`header`（标题、副标题、`template` 语义色如 `red/orange/wathet/green/blue/grey`、`text_tag_list` 状态徽章）→ `body.elements`（`div`+`fields` 双列键值、`column_set`→`column` 多栏网格、`markdown`、`table`、`hr`、`note` 底部备注、`img`、交互按钮 `button`/`action`）→ `card_link` 整卡链接。
   - **`@larksuite/openclaw-lark`**（OpenClaw 官方飞书插件）采用 **IR（Intermediate Representation）双路解耦**：面向人类 UI 保留卡片的视觉层级（色条 Header、双列 Field 键值表、可点击链接按钮），面向 LLM Context 则将卡片压缩为紧凑的 Markdown 键值与 `[按钮名](URL)` 摘要，并针对 CardKit 引用卡片（`{ type: "card", data: { card_id } }`）提供降级占位说明，避免模型在无意义的布局属性上消耗数千 Token。

### 2.3 【设计】AIU-SPY 飞书卡片「一次归一化 · 双路投影」方案

1. **统一卡片解析器 `parseFeishuInteractiveCard(rawTextOrJson)`（纯函数、零副作用、前后端同构可用）**：
   - **输入兼容三态**：① `[卡片] <prefixTitle> {JSON}`（`lark-chat-ops` / `larkx` Protobuf 格式）；② 纯 `{ "schema": "2.0", "header": ..., "body": ... }` 或 Card 1.0 `{ "config": ..., "header": ..., "elements": ... }`；③ 已存入 `spy.db` / `v1_clues` 的历史消息字符串（**无需重跑历史同步，读出时即时解析渲染！**）。
   - **多端 URL 优先级归一**：编写 `resolveFeishuMultiUrl(node)`，按桌面优先顺序提取：`pcURL || pc_url || default_url || url || href || iosURL || ios_url || androidURL || android_url`，仅保留安全协议 `https?://` 与 `lark://` / `feishu://`。
   - **Protobuf & v1/v2 元素全覆盖归一为 `FeishuCardMetaV1`**：
     - `header`: `{ title, subtitle?, templateTone: 'danger' | 'warning' | 'success' | 'info' | 'neutral', statusTags: string[] }`（从 `header.template` 如 `red`/`carmine`→`danger`、`orange`/`yellow`→`warning`、`green`/`turquoise`→`success`、`blue`/`wathet`→`info` 映射）；
     - `blocks`:
       - `kv_grid`：将 `div.fields` 或全为短键值文本的 `column_set` 转为紧凑双列/多列属性网格；
       - `markdown`：递归拼接 `content`、`property.content` 与 Protobuf `originTag: "lark_md"` 下的嵌套 `elements[]`（转换 `<at id=...>name</at>`、`<font color='...'>`、行内代码与链接）；
       - `table`：解析 Card 2.0 `columns`（`name` → `display_name`）与 `rows` 为标准表头+行数组；
       - `image`：同时提取 `img_key` 与 `image_key` 生成 `/api/v1/feishu/image/:key`；
       - `hr` / `note`：分割线与次要元信息底栏；
       - `actions`：提取 `action.actions[]` 与独立 `tag: "button"` 的 `{ label, url?, style: 'primary' | 'danger' | 'default' }`（无 URL 的纯回调按钮在镜像端标为只读胶囊，有 URL 的渲染为可直接跳转外链按钮）。
2. **双路输出投射**：
   - **UI 路（`FeishuCardBlock.tsx` 嵌入 `ChatBubbleItem` 与 `ConversationMessage`）**：渲染带顶部语义色条、状态 Tag、紧凑双列 KV 面板、原生表格与外链按钮组的精致卡片，并提供右上角「展开原始文本」轻量切换。
   - **LLM / 检索路（`card.llmMarkdown`）**：将原本 2,500+ 字符的 JSON 压缩为 120~280 字符的干净 Markdown（例如 `[卡片 · 线上告警] 服务: payment-api | 状态: P1 触发 | [查看工单](https://meego.feishu.cn/...)`），同时让 `unpackMessageContexts` 与 `extractBugTicketUrl` 能直接识别卡片按钮里的 Meego / MR / 飞书文档链接！

---

## 三、问题 3 深度追踪：「近 10 天与我相关」会话旁的数字角标（`旁边标数字是什么意思很迷惑`）

### 3.1 源码追踪：为什么会出现 `16`、`49`、`62` 且永远消不掉？

1. **写入端无差别累加（含历史补拉与本人已回场景）**：
   - 在 [`engine/src/sensors/feishu-sync.ts:1343-1346`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L1343-L1346)：
     ```ts
     unread_count:
       created && !isSelf && !isMutedGroupNoMention
         ? session.unread_count + 1
         : session.unread_count,
     ```
     只要一条非本人消息首次写入本地 `session_messages`（`created === true`），无论它是刚刚收到的实时消息，还是 `syncRecentChatsFromServer`（[`lark-chat-ops.ts:426-464`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L426-L464)）或用户点开会话触发 `syncSingleChatHistory`（[`lark-chat-ops.ts:531-594`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L531-L594)）从飞书拉回来的**几天前早在飞书里读过的历史消息**，`unread_count` 都会逐条 `+1`！用户第一次点进某个会话，反而会因为触发 30 条历史补拉而凭空多出二十几个「未读」！
   - 更反直觉的是：当用户在飞书客户端亲自回复了对方（`isSelf === true`，[`feishu-sync.ts:1365`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L1365)），代码自动消掉了关联 Matter/Clue，但第 1346 行**保留了旧的 `session.unread_count` 不清零**！
2. **双传输层同会话合并时直接相加翻倍**：
   - 在 [`engine/src/twin-v1/http-handler.ts:447-450`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L447-L450)：
     ```ts
     const totalUnread = sortedMembers.reduce(
       (acc, m) => acc + (m.attention_state === 'muted' ? 0 : Math.max(0, m.unread_count || 0)),
       0,
     );
     ```
     当同一位同事或同一个群同时存在旧 `lark:oc_...` 行（如 `unread_count = 31`）与新 `lark:<numeric>` 行（如 `unread_count = 31`）时，`totalUnread` 把两边重复镜像的计数直接相加变成 `62`！
3. **读取端缺失清零闭环**：
   - 全局检索 `markSessionRead`（定义于 [`engine/src/db.ts:5468-5485`](file:///Users/bytedance/Documents/aiu-spy/engine/src/db.ts#L5468-L5485)）证明：在 `/api/v1/*` 体系下，仅有 `POST /api/v1/clues/act`（[`http-handler.ts:1585`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1585)）和 `POST /api/v1/sessions/:key/send-self`（[`http-handler.ts:2020`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L2020)）会调用 `markSessionRead`。
   - **当用户在左栏点击进入会话页面（触发 `GET /api/v1/sessions/:key`，[`http-handler.ts:1751-1827`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1751-L1827)）浏览完全部消息时，服务端只更新了 `v1_tracked_sessions.last_viewed_at`，从未调用 `spyDb.markSessionRead`！** 因此那些没有任何待办卡的会话，旁边的 `16`、`49`、`62` 永远无法通过点阅消除。
4. **UI 视觉同构加剧认知负担**：
   - [`http-handler.ts:563-570`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L563-L570) 将 `totalUnread` 塞入 `badgeLabel = String(totalUnread)` 且 `badgeTone = 'mint'`；
   - [`SidebarRail.tsx:192-196`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/SidebarRail.tsx#L192-L196) 用薄荷绿高亮胶囊渲染该数字，与上方主导航「分身 `needsYouCount`（待你拍板事项数）」（第 287–291 行）视觉权重几乎一致，让用户误以为该群有 49 件事等着自己处理。同时 [`SidebarRail.tsx:138`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/SidebarRail.tsx#L138) 预留的 `session.badgeLabel === '待回'` 分支在真实后端中**从未被赋值**（仅存在于 `mockData.ts`）。

### 3.2 行业标杆产品对比（Linear / Slack / Telegram / Beeper·Rakazo）与重设计

| 产品 | 被动同步/旁观频道指示 | 强行动诉求（Actionable）指示 | 核心 UX 铁律 |
|---|---|---|---|
| **Linear** | 左侧 Team / Project 列表**绝不显示未读工单总数** | 仅 `Inbox` 与 `Triage` 显示精确待处理数字角标 | **Badge = My Action Queue**：数字必须能被用户清零（Inbox Zero），不能清零的统计量绝不做成角标 |
| **Slack** | 普通频道有新消息仅标题加粗或极小灰点，**无数字** | 红色数字胶囊严格限定于 `@我`、1v1 DM 或显式关键词命中 | 区分「有人说话（Activity）」与「找我办事（Mention/Obligation）」 |
| **Telegram** | 免打扰/归档群用低对比浅灰胶囊，打开或他端已读实时归零 | 高对比主色胶囊仅用于未静音直接消息与 `@` | 若客户端无跨端 Read Cursor 同步能力，绝不能伪造未读计数 |
| **AIU-SPY（分身定位）** | `larkx` `chats()` 仅暴露会话最新 `lastPosition`（[`personal.py:70`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L70)），**无飞书手机/桌面端已读游标 `read_position`** | 分身拥有精确的 `v1_clues`（`status === 'needs_you'`）待拍板台账 | **分身不是第二个飞书未读计数器，而是注意力过滤器** |

**【设计】AIU-SPY 左栏会话指示器重构方案**：
1. **彻底废除将 `spy.db` 累计镜像行数 `totalUnread` 渲染为数字胶囊**：
   - **仅当该会话存在未结待拍板线索（`openNeedsYouClues.length > 0`）时**，才显示高优先级胶囊（如琥珀/薄荷色 `待拍板 1` 或数字 `1`，对应真实可清零的 Clue 数！）；
   - 若无待拍板线索，但自上次在分身打开会话（`lastViewedAt`）且晚于本人最后一次发言（`maxSelfTs`）之后有新消息到达，仅渲染一颗克制的 `6px` 呼吸小圆点（代表「有新上下文」），**不标 `16 / 49 / 62` 这种无意义数字**。
2. **补齐读写闭环**：
   - 在 `GET /api/v1/sessions/:key`（打开会话）以及 `feishu-sync.ts` 检测到 `isSelf === true`（本人在飞书客户端发言）时，对所有关联 `aliasKeys` 同步执行 `spyDb.markSessionRead(k, ts)`；
   - 在 `isStaleHistory` / `syncSingleChatHistory` 历史回填路径中，禁止累加 `unread_count`。

---

## 四、问题 4 深度追踪：自主权档位切换回弹（`切换 托管 auto 到 拟稿 会再弹回来`）

逐行追踪单会话顶栏与全局顶栏两条路径，定位出 **4 个独立但相互叠加的回弹根因**：

### 4.1 路径 A：单会话顶栏（`SessionTopHeader` → `useSessionView` → `POST /api/v1/sessions/:key/tier` → `AutonomyEngineV1.evaluate`）

1. **根因 4A（立即回弹 · 100% 必现于委托盯防会话）：`v1_session_missions` 的 `missionActiveTier` 硬覆盖 `session` 规则**
   - 当会话曾通过主分身开启委托跟进（`v1_session_missions` 中 `lease_state = 'active'`，`tier = 'auto' | 'bypass'`）时：
   - 用户在会话页顶栏点击「拟稿（`default`）」（[`SessionTopHeader.tsx:118`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/SessionTopHeader.tsx#L118)）→ [`useSessionView.ts:604`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L604) 先乐观设置 `effectiveTier: 'default'`。
   - 请求到达 [`http-handler.ts:1886-1975`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1886-L1975)（`POST /api/v1/sessions/:key/tier`）：
     - 第 `1896-1913` 行删除了旧的 `scopeKind === 'session'` 规则，并写入新的 `{ scopeKind: 'session', tier: 'default' }` 规则；
     - **但全程没有调用 `twinV1.autonomy.completeMission` 或修改 `v1_session_missions` 表！**
   - 紧接着第 `1971` 行调用 `enrichSessionViewWithSpyDb(sessionKey)` → [`clues-engine.ts:1945`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1945)（`buildSessionTrackingView`）→ [`autonomy-v1.ts:461-467`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/autonomy-v1.ts#L461-L467)：
     ```ts
     const matchedRule = matchingRules[0]; // { scopeKind: 'session', tier: 'default' }
     const mission = this.getMission(input.sessionKey); // 仍为 active, tier: 'auto'!
     const missionActiveTier =
       mission && mission.leaseState === 'active' ? mission.tier : undefined; // 'auto'
     const resolvedTier: AutonomyTierV1 =
       matchedRule?.scopeKind === 'clue'
         ? matchedRule.tier
         : missionActiveTier ?? matchedRule?.tier ?? settings.globalInitialTier; // 返回 'auto'!!
     ```
   - 于是 `POST /api/v1/sessions/:key/tier` 返回的 `res.view.effectiveTier` 依然是 `'auto'`！前端 [`useSessionView.ts:608`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L608) 执行 `setView(res.view)`，按钮在几毫秒内**直接从「拟稿」弹回「托管 auto」**！左栏 [`SidebarRail.tsx:356`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/SidebarRail.tsx#L356)（`const resolvedTier = mission?.tier ?? session.effectiveTier`）同样优先读取 `mission?.tier` 持续显示 `AUTO`。

2. **根因 4B（220ms 延迟回弹）：`RULE_SPECIFICITY_RANK` 优先级倒挂 + 前后端 `senderName` 入参不对称**
   - 在 [`engine/src/twin-v1/types.ts:26-33`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/types.ts#L26-L33) 中：
     ```ts
     export const RULE_SPECIFICITY_RANK: Record<RuleScopeKindV1, number> = {
       clue: 1,
       person_category: 2,
       session_category: 3,
       person: 4,
       session: 5,
       category: 6,
     };
     ```
   - `POST /api/v1/sessions/:key/tier`（[`http-handler.ts:1898`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1898)）只清理了 `r.scopeKind === 'session'` 的规则：
     - 若存在 `session_category`（rank 3，如 `fact_query → auto`），`buildSessionTrackingView`（[`clues-engine.ts:1950`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1950) 固定传 `category: 'fact_query'`）立即命中 rank 3 规则弹回 `'auto'`；
     - 若存在 `person`（rank 4，如「陈祺悦 → auto」），由于 `buildSessionTrackingView` **未传 `senderName`**，第一次响应看似切到了 `'default'`；但 220ms 后 SSE `v1.sync` 触发 `GET /api/v1/bootstrap` → `buildCanonicalSessions`（[`http-handler.ts:542-551`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L542-L551) **传入了 `senderName: displayTitle`**），`person(4)` 击败 `session(5)` 算出 `tracked.effectiveTier = 'auto'`，导致 `sessionSpecificSignature`（[`useSessionView.ts:167`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L167)）跳变并把会话状态再度拉偏！

3. **根因 4C（网络并发竞态 + 在途倒计时未撤回）：`SessionTrackingPage.tsx:220-223`**
   - 在 [`SessionTrackingPage.tsx:220-223`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/SessionTrackingPage.tsx#L220-L223)：
     ```tsx
     onSelectSessionTier={(tier) => {
       void sessionState.handleSetSessionTier(tier);
       void workspace.refresh();
     }}
     ```
     两句异步调用在**同一帧并发发出**，`GET /api/v1/bootstrap` 往往在 `POST /api/v1/sessions/:key/tier` 落库前就读取了旧的 `'auto'` 快照返回前端。
   - 同时在 [`http-handler.ts:1921`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1921)（`if (c.status !== 'needs_you') continue;`）：若切换前已有 Clue 处于 `delayed_send`（15 秒流光倒计时待发），用户紧急切回「拟稿」或「严管」试图刹停时，后端**没有取消/撤回 `v1_outbound_queue` 中 `status === 'countdown'` 的在途代发任务**！

### 4.2 路径 B：全局档位栏（`ChiefHomePage.tsx` / `FeishuIngressBar.tsx` → `updateSettings` → `POST /api/v1/autonomy/settings`）

- [`ChiefHomePage.tsx:331-333`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/ChiefHomePage.tsx#L331-L333) 与 [`FeishuIngressBar.tsx:59`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/FeishuIngressBar.tsx#L59) 调用 `workspace.updateSettings({ globalInitialTier: tier })`（[`useTwinWorkspace.ts:860-876`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useTwinWorkspace.ts#L860-L876)）。
- **竞态点**：`useTwinWorkspace.refresh()`（[`useTwinWorkspace.ts:149-152`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useTwinWorkspace.ts#L149-L152)）对 `inFlightOptimisticRef` 仅保护了 `chiefMessages`，未保护在途的 `autonomySettings` 修改；当 SSE `v1.sync` / `session.updated` 的 220ms 防抖 `bootstrap()` 请求已在飞行中时，旧 `bootstrap` 响应晚于点击动作抵达会短暂覆盖乐观更新的 `globalInitialTier`。
- **语义断层**：[`http-handler.ts:2133-2141`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L2133-L2141) 只更新 `v1_autonomy_settings` 单行冷启动默认值，既不重算当前未结 `v1_clues` 的 `effectiveTier`，也不暂停已处于 `auto` 的 `v1_session_missions`，当用户想把全局从 `auto` 切回 `拟稿` 降级时，已挂了规则或 Mission 的会话仍全部维持 `AUTO`。

### 4.3 【设计】确定性单调档位切换修复方案

1. **`POST /api/v1/sessions/:key/tier` 原子收敛**：
   - 当目标 `tier` 为 `'default' | 'strict' | 'inherit'` 时：遍历全部 `aliasKeys` 调用 `twinV1.autonomy.completeMission(ak, '用户手动切回非托管档位', true)`，同时清理同会话的 `session_category` 规则，并对所有 `status === 'countdown'` 的 `v1_outbound_queue` 记录执行 `recallOutbound` 并将关联 `delayed_send` Clue 退回 `needs_you`；
   - 当目标 `tier` 为 `'auto' | 'bypass'` 且该会话存在活跃/暂停 Mission 时，同步更新该 Mission 的 `tier` 与 `leaseState = 'active'`；
   - 将显式会话级覆盖（或 P2P 中同名的 `person` 规则）对齐：在 1v1 P2P 会话中手动切换顶栏档位时，若存在同名 `person` / `person_category` 规则，一并更新或按 `updatedAt` 最新显式指令优先，且统一 `buildSessionTrackingView` 与 `buildCanonicalSessions` 的 `evaluate` 入参。
2. **前端消除并发竞态**：
   - [`SessionTrackingPage.tsx:220-223`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/SessionTrackingPage.tsx#L220-L223) 改为串行 `await sessionState.handleSetSessionTier(tier); await workspace.refresh();`；
   - `useTwinWorkspace.updateSettings` 引入递增 `settingsMutationSeqRef`，禁止飞行中的旧 `bootstrap()` 覆盖更新的本地设置。

---

## 五、问题 5 深度追踪：上下文陈旧与已得出原因/结论对话未自动收敛

> 用户原话：「分身识别的都是很老的信息，比如与 kefuxin 的对话都不是最新的而是很老的，而且对话能看出来我们已经知道这个问题的原因和结论了」

顺着源码逐层解剖，这一现象是由**「飞书增量拉取盲区」+「`oc_` 与数字主键分裂」+「Clue 切片冻结」+「P2P 收敛状态机缺失与强制兜底建卡」**四个环环相扣的机制共同导致的。

### 5.1 为什么分身读到的 `kefuxin` 对话是「很老的信息」？（三大数据源断层）

1. **断层 A（最致命的代码级 Bug）：`lark:oc_...` 与 `lark:<numeric>` 主键分裂导致 Chief 直读了迁移前的冻结旧表！**
   - 在 [`http-handler.ts:294-307`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L294-L307) 中，`buildCanonicalSessions` 通过私聊同名匹配将旧 `lark-cli` 时期的 `lark:oc_...` 会话与新 `lark-chat-ops` 单源时期的 `lark:<digits>` 会话合并，并**硬性规定优先选 `lark:oc_...` 作为主 `sessionKey`**（第 `296-298` 行），甚至在第 `600-625` 行把活跃 `v1_clues` 的 `sessionKey` 也改写保存为 `lark:oc_...`！
   - 然而，在实时单源运行期，`LarkChatOpsSensor`（[`lark-chat-ops.ts:341-343`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L341-L343)）遵循 *"numeric LarkAgentX chat IDs remain canonical (`lark:<digits>`)"*，**所有新收发的飞书消息全部写入 `lark:<digits>` 分区，`lark:oc_...` 分区自停用轮询起就永远停留在几天前的旧消息上！**
   - 现在看主分身（Chief）是怎么读消息的：
     - [`chief-tools.ts:80-140`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-tools.ts#L80-L140)（`listAllCandidateSessions`）与 [`chief-service.ts:1039-1130`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L1039-L1130)（`buildChiefSituationalContext`）**完全没有做双键合并**！
     - 当 `detectMentionedSessionsInText`（[`chief-tools.ts:175-221`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-tools.ts#L175-L221)）或模型调用 `read_session_context` 命中了 `lark:oc_...` 主键后，[`chief-tools.ts:227-295`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-tools.ts#L227-L295) 的 `loadFullSessionTranscript(deps, sessionKey, 28)` 只执行 `deps.spyDb.listSessionMessages(sessionKey, limit)`——**只查了死掉的旧 `lark:oc_...` 键，把旁边 `lark:<digits>` 里最新的几十条真实对话漏得一干二净！**（对比之下，UI 会话页 `enrichSessionViewWithSpyDb` 在 [`http-handler.ts:1077`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1077) 遍历了 `for (const k of aliasKeys)`，所以用户在会话详情页能看到新消息，而主分身却只能看到老掉牙的历史！）

2. **断层 B：`LarkChatOpsSensor` 仅在启动瞬间补拉一次 Top 15 会话，运行期/唤醒后/提问前零服务端增量校准**
   - [`lark-chat-ops.ts:1329-1337`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L1329-L1337) 只在建立 `listen()` 前跑一次 `catchUpMissedHistory(15)`。
   - 且 [`lark-chat-ops.ts:395-412`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L395-L412) 的候选池来自 `client.chats({ limit: 80 })`（底层 [`personal.py:68-71`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L68-L71) 读的是 `larkx` 本地 SQLite 表，离线/休眠期间 `lastPosition` 根本不会变！）与本地旧会话交错取前 15 个——排在第 16 名之后的活跃会话即使刚在手机端聊了 20 句，若合盖休眠错过了 WS 帧，守护进程**永远不会主动去拉它的 `history()`**。
   - 当用户向主分身提问（[`chief-service.ts:2176-2197`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L2176-L2197)）时，既没有针对点名联系人（如 `kefuxin`）调用 `syncSingleChatHistory`，也没有在汇报态势前做轻量增量拉取。

3. **断层 C：`v1_clues` 快照与时间戳在创建时刻冻结**
   - [`chief-service.ts:995, 1001, 2261`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L995) 在拼装态势快照时使用 `c.createdAt || c.updatedAt`、`c.triggerMsgId` 和 `c.summary`。一旦某条旧 Clue 未被正确关闭，后续不触发重生成的对话进展永远不会回填到这条 Clue 的上下文摘要中，导致主分身反刍几天前的旧触发句。

### 5.2 为什么「对话已经看出问题原因和结论了」，分身却没关闭待办、甚至重新建卡？

追踪一段典型的工程师双人排查对话（以用户与 `kefuxin` 为例）：
- **Turn 1（kefuxin）**：「这个地方为什么会偶发异常？」→ 触发 Clue #1（`status = 'needs_you'`）。
- **Turn 2（用户本人在飞书回复）**：「刚定位到了，是因为 X 缓存没刷新，改成 Y 就可以了」→ [`clues-engine.ts:1135`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1135) 的 `settleMatchingCluesOnSelfReply` 将 Clue #1 结清（`status = 'handled'`）。
- **Turn 3（kefuxin 随后回复确认结论）**：「原来是缓存没刷新的原因！那结论清楚了，后续按这个方案走」或「明白原因了，是我们这边配置漏了，我改一下」。

此时查看 [`clues-engine.ts`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts) 与 [`epistemic-probes.ts`](file:///Users/bytedance/Documents/aiu-spy/engine/src/brain/epistemic-probes.ts) 在 **Turn 3** 发生了什么【事实】：

1. **普通会话无收敛判定**：[`clues-engine.ts:1203-1219`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1203-L1219) 的解决检测正则**仅在 `isMissionActive === true` 时才执行**！普通 P2P 与群聊完全跳过。
2. **P2P 跳过 L1 快速筛查，直入无出口的 `DeepClueDraftSchema`**：
   - Turn 3 不是单纯的「收到/好的」（不匹配 `PURE_ACK_RE`），在 P2P 会话中 L0 直接判为 `direct_clue`，跳过 `FastClueTriageSchema`（第 `1273` 行），直接进入第 `1383` 行的 `DeepClueDraftSchema`！
   - 查看 [`clues-engine.ts:380-388`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L380-L388)：
     ```ts
     const DeepClueDraftSchema = z.object({
       summary: z.string(),
       ghostAnnotation: z.string(),
       draftReply: z.string().optional(),
       needsDecision: z.boolean().optional(),
       decisionPrompt: z.string().optional(),
       decisionOptions: z.array(z.string()).optional(),
       urgentWaitingOnUser: z.boolean(),
     });
     ```
     **Schema 中根本没有 `resolutionState` 或 `actionRequired: boolean` 字段！模型没有任何合法出口表达「双方已定位根因并达成结论，无需再打扰用户」！**
3. **第 `1452-1456` 行「零静默丢弃兜底」反成误报放大器**：
   - 即便大模型看懂了对话已结束、故意把 `draftReply` 留空，[`clues-engine.ts:1452-1456`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1452-L1456) 紧接着执行：
     ```ts
     } else if (!decisionPrompt && (msg.chatType === 'p2p' || msg.isAtMe)) {
       decisionPrompt = '对方消息上下文待明确，选择下一步处理方式：';
       decisionOptions = ['追问具体报错或上下文细节', '先回复在看，稍后给结论', '交由分身自动追问跟进'];
     }
     ```
     **硬生生把一条已经水落石出的结案回复，包装成了一条全新的 `status = 'needs_you'` 待拍板卡片！**
4. **`EpistemicProbeEngine` 与本地实时消息流脱节**：
   - 全局检索 [`chief-service.ts`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts) 证明：`this.epistemic.recordSessionMessage` **在整个生产运行时中调用次数为 0**！`EpistemicProbeEngine` 内存中的 `this.sessionMessages` 只在 Clue 创建时灌入过一次初始切片（[`epistemic-probes.ts:745`](file:///Users/bytedance/Documents/aiu-spy/engine/src/brain/epistemic-probes.ts#L745)），对 `spy.db` 里后续到达的讨论完全失明。
   - 并且 [`epistemic-probes.ts:1370-1372`](file:///Users/bytedance/Documents/aiu-spy/engine/src/brain/epistemic-probes.ts#L1370-L1372) 要求同事回复必须显式带 `replyToMsgId === triggerMsgId` 或 `threadId` 才纳入 `peerMap`——而飞书 1v1 私聊与常规群聊接话几乎从不逐条点「引用回复」，导致 P2P 后续收敛消息 100% 被探针忽略；此外 `PEER_EXPLICIT_RESOLVED_RE`（第 `325-326` 行）仅匹配「已解决/已修复」等字面词，无法识别「定位到原因是 X，结论按 Y 办」的因果闭环语义。

### 5.3 业界前沿对比与【设计】对话认知状态机（Conversational Epistemic State Machine）

结合本仓 [`docs/research-memory-agents.md`](file:///Users/bytedance/Documents/aiu-spy/docs/research-memory-agents.md) 一手调研（**GBrain Open-Loop Engine**、**Zep/Graphiti 双时态失效**、**Hindsight 代码侧时间排序与级联 `ends`**、**Linear Triage 状态机**）：
- **GBrain 的铁律**（`docs/guides/open-loops.md`）：① *只看线程最新尾部保证最新回复可见*；② *数据源过期时绝不自信输出旧待办（"stale-but-confident output is worse than none"）*；③ *确定性轮转检测 + 模型语义判断分离*。
- **Zep / Hindsight 的铁律**：**LLM 只负责判别语义状态转移（如是否达成结论/是否取代旧疑问），代码按消息物理水位（`position` / `occurredAt`）执行确定性核销**，防止乱序历史回填反向复活已结事项。

**【设计】四步根治架构**：

1. **抽取全局统一的 `resolveCanonicalSessionKeys(spyDb, keyOrQuery)`**：
   - 将 `http-handler.ts` 独享的 `lark:oc_...` ↔ `lark:<numeric>` 并查集合并逻辑下沉到公共模块，供 `chief-tools.ts`（`listAllCandidateSessions` / `loadFullSessionTranscript`）、`chief-service.ts`（`buildChiefSituationalContext`）、`clues-engine.ts` 与 `epistemic-probes.ts` 共同调用；
   - **反转主键优先级**：当会话已有 `numeric_chat_id` 时，统一向活跃的单源实时主键靠拢，且 `loadFullSessionTranscript` 必须聚合所有 `aliasKeys` 的消息按 `(occurredAt, position)` 去重升序输出最新 28 条！
2. **Pre-Chief & Pre-Mention JIT 新鲜度同步屏障（Freshness Pre-Sync）**：
   - 在 `sendToChief` 执行前：① 若用户点名了具体联系人/群（如 `kefuxin`），立即调用 `larkChatOps.syncSingleChatHistory(numericChatId, { count: 30 })`（限时 `900ms`）；② 若为全局态势问询（「现在什么情况 / 有什么待办」），对所有当前 `activeClues` 所属会话 + Top 8 近期活跃会话执行轻量并发 `syncSingleChatHistory`（限时 `1200ms`），并增加后台每 3 分钟心跳微同步与 macOS 唤醒（`wake`）自动重同步。
3. **活跃 Clue 滑动尾部注入（Sliding Tail Overlay）**：
   - 在 `buildChiefSituationalContext` 与 `reconcileEpistemicState` 读取任何 `status === 'needs_you'` 的 Clue 时，实时从 `spy.db`（全 `aliasKeys`）拉取 `occurredAt > clue.triggerOccurredAt` 的最新 10 条对话拼成 `【触发后最新后续对话】`——即使 Clue 是昨天创建的，主分身也能一眼看到随后 10 句里双方已经把根因聊透了！
4. **五态对话收敛状态机（`ConversationalThreadState`）与 Schema 出口**：
   - 定义显式会话议题状态：
     `open_question`（提出问题/诉求）→ `investigating`（排查中）→ `root_cause_identified`（已定位原因）→ `conclusion_aligned`（双方已明确结论/下一步归属他人）→ `resolved_in_chat`（闭环无需分身介入）。
   - **升级 `DeepClueDraftSchema` 与 `FastClueTriageSchema`**：
     增加必填枚举 `threadResolution: 'needs_my_reply' | 'needs_my_decision' | 'fyi_no_reply_needed' | 'already_resolved_or_concluded'` 与 `resolutionReason?: string`。
   - **状态转移守卫**：
     - 当新到达的 `peer` 或 `self` 消息使模型判出 `threadResolution === 'already_resolved_or_concluded'` 或 `'fyi_no_reply_needed'` 时：
       1. **若该会话/话题存在未结 Clue** → 自动将其核销为 `status = 'handled'`（`handledNote = '对话已明确原因与结论，自动结清：' + resolutionReason`），同步关闭对应 `v1_obligations`；
       2. **若不存在未结 Clue** → 直接静默归档证据（`triggered: false`），**严禁进入 `clues-engine.ts:1452-1456` 的兜底三选一建卡分支**（该兜底分支仅允许在 `threadResolution === 'needs_my_decision'` 或明确提问未获解答时触发！）。
   - **打通 `EpistemicProbeEngine` 实时流**：在 `TwinV1Service.ingestInboundFeishu` 中对每条真实消息调用 `this.epistemic.recordSessionMessage(...)`，并在 P2P 会话中放宽 `belongsToTriggerThread`（P2P 单线程窗口内无需强制 `replyToMsgId` 引用即可参与收敛判定）。

---

## 六、一手参考来源索引（Primary Sources）

### 6.1 本仓与 `node_modules` 一手代码锚点
1. **图片缓存与服务链路**：
   - [`engine/src/twin-v1/http-handler.ts:966-984, 1214-1289, 1765-1799`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1214-L1289)
   - [`engine/src/sensors/lark-chat-ops.ts:804-889`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L804-L889)
   - [`engine/src/sensors/feishu-sync.ts:69-107, 469-540, 798-908, 1240-1314`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L469-L540)
   - [`engine/src/twin-v1/chief-service.ts:1183-1255`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L1183-L1255)
   - [`engine/src/db.ts:5712-5795`](file:///Users/bytedance/Documents/aiu-spy/engine/src/db.ts#L5712-L5795)
   - [`web-src/components/ImageLightbox.tsx:9-128`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ImageLightbox.tsx#L9-L128)、[`web-src/components/ChatBubbleItem.tsx:256-305`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/ChatBubbleItem.tsx#L256-L305)、[`web-src/hooks/useSessionView.ts:133-226`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L133-L226)、[`web-src/public/sw.js:24-45`](file:///Users/bytedance/Documents/aiu-spy/web-src/public/sw.js#L24-L45)
   - [`mac/Sources/SpyMac/GhostLarkWindow.swift:276-282`](file:///Users/bytedance/Documents/aiu-spy/mac/Sources/SpyMac/GhostLarkWindow.swift#L276-L282)
2. **飞书卡片入站与 SDK 转换器**：
   - [`node_modules/@byted/lark-chat-ops/index.js:89-98`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/index.js#L89-L98)、[`personal.py:33-72`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L33-L72)、[`runtime-profile/install.py:11-13`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/runtime-profile/install.py#L11-L13)
   - [`node_modules/@larksuiteoapi/node-sdk/es/index.js:106238-106335, 106815-106874`](file:///Users/bytedance/Documents/aiu-spy/node_modules/@larksuiteoapi/node-sdk/es/index.js#L106238-L106335)
   - [`engine/src/sensors/feishu.ts:648-662`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu.ts#L648-L662)、[`engine/src/sensors/lark-ws.ts:205-244, 314-321`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-ws.ts#L205-L244)、[`engine/src/funnel.ts:20-38`](file:///Users/bytedance/Documents/aiu-spy/engine/src/funnel.ts#L20-L38)
3. **会话未读计数与左栏徽标**：
   - [`engine/src/db.ts:342, 5319-5358, 5468-5485`](file:///Users/bytedance/Documents/aiu-spy/engine/src/db.ts#L5468-L5485)
   - [`engine/src/sensors/feishu-sync.ts:1337-1361`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts#L1337-L1361)
   - [`engine/src/twin-v1/http-handler.ts:447-450, 563-570, 1582-1587, 1751-1827, 2017-2022`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L447-L450)
   - [`web-src/components/SidebarRail.tsx:58-61, 133-203, 287-291`](file:///Users/bytedance/Documents/aiu-spy/web-src/components/SidebarRail.tsx#L133-L203)
4. **自主权档位评估与状态同步**：
   - [`engine/src/twin-v1/types.ts:26-33`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/types.ts#L26-L33)
   - [`engine/src/twin-v1/autonomy-v1.ts:321-344, 415-468, 562-713`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/autonomy-v1.ts#L415-L468)
   - [`engine/src/twin-v1/clues-engine.ts:1899-1955`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1899-L1955)
   - [`engine/src/twin-v1/http-handler.ts:539-574, 1886-1975, 2133-2141`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/http-handler.ts#L1886-L1975)
   - [`web-src/pages/SessionTrackingPage.tsx:220-223`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/SessionTrackingPage.tsx#L220-L223)、[`web-src/hooks/useSessionView.ts:602-615`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useSessionView.ts#L602-L615)、[`web-src/hooks/useTwinWorkspace.ts:147-179, 860-876`](file:///Users/bytedance/Documents/aiu-spy/web-src/hooks/useTwinWorkspace.ts#L860-L876)、[`web-src/pages/ChiefHomePage.tsx:324-345`](file:///Users/bytedance/Documents/aiu-spy/web-src/pages/ChiefHomePage.tsx#L324-L345)
5. **态势感知、历史同步与对话收敛状态机**：
   - [`engine/src/sensors/lark-chat-ops.ts:387-606, 1309-1373`](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L387-L606)
   - [`engine/src/twin-v1/chief-service.ts:199-258, 417-428, 853-912, 969-1173, 2160-2280`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-service.ts#L969-L1173)
   - [`engine/src/twin-v1/chief-tools.ts:80-295, 680-752`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/chief-tools.ts#L80-L295)
   - [`engine/src/twin-v1/clues-engine.ts:366-389, 1117-1241, 1383-1464, 2135-2263`](file:///Users/bytedance/Documents/aiu-spy/engine/src/twin-v1/clues-engine.ts#L1117-L1464)
   - [`engine/src/brain/epistemic-probes.ts:325-330, 729-800, 1306-1410, 1855-1940, 2540-2718`](file:///Users/bytedance/Documents/aiu-spy/engine/src/brain/epistemic-probes.ts#L1306-L1410)
   - [`docs/research-memory-agents.md:113-185`](file:///Users/bytedance/Documents/aiu-spy/docs/research-memory-agents.md#L113-L185)

### 6.2 外部一手文档与开源仓库
- **飞书开放平台 Card JSON 2.0 结构规范**（`schema: "2.0"`、`body.elements`、`column_set`、`table`、`behaviors` → `open_url` 多端跳转）：`https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-structure`
- **OpenClaw 官方飞书插件 `@larksuite/openclaw-lark` & Markdown IR 管线**：`https://github.com/larksuite/openclaw-lark`、`https://docs.openclaw.ai`
- **`foxzool/open-lark`（Rust 飞书开放平台 SDK Card v1/v2 组件模型）**：`https://github.com/foxzool/open-lark`
- **`cv-cat/LarkAgentX`（`@byted/lark-chat-ops` 上游个人飞书协议栈）**：`https://github.com/cv-cat/LarkAgentX`（commit `d288ef4df8a42f6286c5506b7185f64430071490`）
- **GBrain Open-Loop Engine & Time-Aware Retrieval**：`https://github.com/garrytan/gbrain/blob/master/docs/guides/open-loops.md`
- **Zep / Graphiti 双时态知识图谱（arXiv:2501.13956）**：`https://github.com/getzep/graphiti`
- **Hindsight 时序状态演化与级联终止（arXiv:2512.12818）**：`https://arxiv.org/abs/2512.12818`
- **Linear Triage & Auto-Close Workflow**：`https://linear.app/docs/triage`
