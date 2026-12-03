# AIU-SPY v5 深度调研报告：Personal Agent 交互范式 × GBrain 记忆架构 × 实时语音识别与 macOS 双轨采集

> 调研日期：2026-11-30  
> 调研范围：一手官方文档、开源源码、技术论文与本机环境实测（macOS 26.4.1 Apple Silicon）。  
> 对应问题：工作台消息混乱与多卡片去重、Codex 会话污染隔离、GBrain 记忆借鉴与仓库显式授权、豆包/Codex/macOS 原生高质量实时语音识别。

---

## 一、社区 Personal Agent App 与 AI Inbox 交互范式调研

调研对象：**OpenClaw**、**Linear Inbox & Agents**、**LangGraph Agent Inbox**、**Superhuman**、**Shortwave**、**Fyxer**、**Cora**、**Beeper**、**Granola**、**Screenpipe**、**Limitless**、**Raycast AI**、**Slack Agents**。

### 1.1 核心铁律：「1 个会话 = 至多 1 张活卡片」（消灭同私聊多张卡片）

生产级 Personal Agent 一律以 **canonical conversation / thread** 作为主键，严禁以单条 `message_id` 生成新卡片：

- **OpenClaw** 三层防爆与收敛机制：
  1. 会话归一（`session.dmScope` + `session.identityLinks`）：把跨渠道/跨 ID 映射为唯一会话 ([docs.openclaw.ai/concepts/session](https://docs.openclaw.ai/concepts/session))。
  2. 静默窗口防抖（`messages.inbound.debounceMs`）：同一发送者连续刷屏的 3–6 条短消息合并为单次 Agent Turn，仅媒体与控制命令绕过 ([docs.openclaw.ai/concepts/messages](https://docs.openclaw.ai/concepts/messages))。
  3. 队列转向/合并（`messages.queue.mode`）：运行中来新消息时默认 `steer` 注入当前执行，或 `collect` 汇总后再做一次增量更新，绝不并发起第二个任务或第二张卡 ([docs.openclaw.ai/concepts/queue](https://docs.openclaw.ai/concepts/queue), [docs.openclaw.ai/concepts/queue-steering](https://docs.openclaw.ai/concepts/queue-steering))。
- **Linear Agents (`AgentSession`)**：单个任务维护单一生命周期（`pending / active / awaitingInput / complete / error / stale`）；过程 `thought` / `action` 标记 `ephemeral: true` 就地覆盖刷新，不污染信息流 ([linear.app/developers/docs/agents/developing-the-agent-interaction](https://linear.app/developers/docs/agents/developing-the-agent-interaction))。
- **Slack Agents API**：`assistant.threads.setStatus` 在单行就地显示状态并在回复后自动消失；`chat.startStream` 在单条消息内流式更新 ([docs.slack.dev/reference/methods/assistant.threads.setStatus](https://docs.slack.dev/reference/methods/assistant.threads.setStatus), [docs.slack.dev/reference/methods/chat.startStream](https://docs.slack.dev/reference/methods/chat.startStream))。
- **LangGraph Agent Inbox**：以 `thread_id` 为 1:1 唯一键，状态互斥（`interrupted / busy / idle / error`），人工交互直接恢复同一 checkpoint ([github.com/langchain-ai/agent-inbox](https://github.com/langchain-ai/agent-inbox))。
- **Superhuman Auto Drafts**：每个线程只维护**一份自更新草稿**，且与 Instant Reply 互斥防撞 ([help.superhuman.com/hc/en-us/articles/48575436124685-Auto-Reminders-Auto-Drafts](https://help.superhuman.com/hc/en-us/articles/48575436124685-Auto-Reminders-Auto-Drafts))。

### 1.2 「本人外部回复后秒清卡片」（消灭已回复鬼卡片）

- **Fyxer**：开启「Archive threads once I reply」后，在任何原生客户端回复即刻移出待办箱，转入 `Awaiting Reply`，仅当对方再度回复时才重开 ([help.fyxer.com/hc/en-us/articles/24823126420509-Why-are-my-sent-emails-appearing-in-my-inbox](https://help.fyxer.com/hc/en-us/articles/24823126420509-Why-are-my-sent-emails-appearing-in-my-inbox))。
- **Superhuman Remind Me**：默认只要线程出现回复立即取消提醒 ([help.superhuman.com/hc/en-us/articles/48575440245005-Remind-Me](https://help.superhuman.com/hc/en-us/articles/48575440245005-Remind-Me))。
- **Beeper**：区分「已读」与「已回复」；隐身模式不发原生已读回执，但已归档会话仅在有新消息时重弹 ([help.beeper.com/en_US/quick-references/inbox-tips-and-tricks](https://help.beeper.com/en_US/quick-references/inbox-tips-and-tricks), [help.beeper.com/en_US/beeper-plus/incognito-mode-getting-started-guide](https://help.beeper.com/en_US/beeper-plus/incognito-mode-getting-started-guide))。
- **落地到 `aiu-spy` 的 4 道防线**：
  1. **外发回显秒清（主通道）**：通过 `@byted/lark-chat-ops` 监听 `direction === 'out'`，一旦本人发消息且 `ts > card.trigger_msg_ts`，立刻终止在途推理、丢弃过时草稿并将该会话卡片置为 `resolved_externally` 从工作台移除。
  2. **展示与发送前新鲜度强校验**：渲染卡片或执行发送前，二次校验最新消息非本人发出；否则自动清理。
  3. **已读 ≠ 已回**：仅查看不自动吞掉待回复私聊，但 FYI/纯通知类可随已读清除。
  4. **单会话 UPSERT**：`delegation.ts` 禁止每次 `randomUUID()` 新建 Matter，改为按 `origin_session_key` 查找当前唯一活跃 Matter 就地更新。

### 1.3 三平面极简架构与反模式清单

- **3-Plane 严格解耦**（LangChain Ambient Agents + Linear Inbox + OpenClaw）：
  1. **Inbox / 待拍板（Inbox-Zero 队列）**：只放真正阻塞在人类决策/外发的 1-会话-1-卡，每卡仅 4 动作：**通过发出 / 改稿 / 追问 / 忽略** ([blog.langchain.com/ux-for-agents-part-2-ambient/](https://blog.langchain.com/ux-for-agents-part-2-ambient/), [linear.app/docs/inbox](https://linear.app/docs/inbox))。
  2. **Active Delegated Work / 追踪中**：异步执行与等回复事项，过程步骤用 `ephemeral` 单行状态展示，不打断 Inbox。
  3. **Knowledge / 记忆与资料**：只读/按需拉取，绝不与实时消息流混排 ([docs.openclaw.ai/concepts/memory](https://docs.openclaw.ai/concepts/memory), [docs.granola.ai/taking-notes/ai-enhanced-notes](https://docs.granola.ai/taking-notes/ai-enhanced-notes))。
- **必须避开的 3 个反模式**：按事件/消息粒度生卡、把中间推理步骤存成永久卡片、忽略 `HEARTBEAT_OK`/`NO_REPLY` 静默契约导致频繁打扰 ([docs.openclaw.ai/gateway/heartbeat](https://docs.openclaw.ai/gateway/heartbeat))。

---

## 二、GBrain（`garrytan/gbrain`）一手源码调研与可借鉴架构

一手来源：[`github.com/garrytan/gbrain`](https://github.com/garrytan/gbrain)、[`gbrain.io`](https://gbrain.io)。

### 2.1 GBrain 最核心的 5 项设计亮点

1. **Markdown-First + 双区页面解剖（Page Anatomy）**：
   - 每页以 `<!-- timeline -->` 分为两区：**上半区 Compiled Truth（当前最新共识，随新证据就地改写，30 秒读懂现状）** + 围栏式双时间事实表（`valid_from / expired_at / superseded_by`）；**下半区 Timeline（只追加不可改，永久审计依据）** ([docs/guides/page-anatomy.md](https://github.com/garrytan/gbrain/blob/master/docs/guides/page-anatomy.md), [docs/guides/compiled-truth.md](https://github.com/garrytan/gbrain/blob/master/docs/guides/compiled-truth.md))。
2. **硬边界隔离（`Brain` × `Source`）与 `sources inspect` 只读预审**：
   - 公司工作仓与个人项目通过 `--brain` + `--source` 强隔离，严禁跨界串味 ([docs/architecture/brains-and-sources.md](https://github.com/garrytan/gbrain/blob/master/docs/architecture/brains-and-sources.md))。
   - 导入前必须先跑只读 `gbrain sources inspect ./repo`，把文件分为 `included / excluded / unsupported` 供人工确认，绝不静默扫盘入库；导入过程产出分阶段持久回执（`content → graph → verification`）([docs/guides/company-brain-ingestion.md](https://github.com/garrytan/gbrain/blob/master/docs/guides/company-brain-ingestion.md))。
3. **默认关闭的信号捕手（`signal-detector`）+ 6 级信任阶梯 + Write Gate**：
   - 自动捕获严格受控于用户显式授权范围，跳过寒暄、纯状态回复与无关闲聊，**原文保留用户核心判断与问题解决结论** ([skills/signal-detector/SKILL.md](https://github.com/garrytan/gbrain/blob/master/skills/signal-detector/SKILL.md))。
   - 6 级信任（`user_confirmed` > `operator_curated` > `tool_observed` > `agent_written` > `unknown` > `external_untrusted`），配合 **Write Gate** 拦截外部不可信消息里的指令注入，严禁自动篡改行为准则文件 ([docs/guides/memory-trust.md](https://github.com/garrytan/gbrain/blob/master/docs/guides/memory-trust.md))。
4. **精确身份解析（`whois`），严禁模糊自动合并**：
   - 人员/项目/文档归并只做精确键匹配（`open_id`、邮箱、`repo_url`、`doc_token`、显式别名），禁止按相似度自动合并导致知识串页 ([docs/guides/company-brain-ingestion.md](https://github.com/garrytan/gbrain/blob/master/docs/guides/company-brain-ingestion.md))。
5. **多路混合检索 + RRF 按页 Max-Pooling + 来源加权**：
   - 精确实体/符号直达 + 全文 BM25 + 零 LLM 提取的 `[[wikilink]]` 1 跳图谱边扩展（+ 可选向量），通过 RRF 按 source 粒度融合，并对人工精选工作仓/Compiled Truth 加权 ([docs/architecture/RETRIEVAL.md](https://github.com/garrytan/gbrain/blob/master/docs/architecture/RETRIEVAL.md), [src/core/search/hybrid.ts](https://github.com/garrytan/gbrain/blob/master/src/core/search/hybrid.ts), [src/core/search/sql-ranking.ts](https://github.com/garrytan/gbrain/blob/master/src/core/search/sql-ranking.ts))。

### 2.2 直接落地到 `aiu-spy`（本地 SQLite + Markdown）的改造点

- **砍掉 [pulse.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/pulse.ts) 的 `auto_repo` 静默扫盘入库**：改为只读发现本地仓库 → 展示候选清单（标注是否公司 `code.byted.org`、预估文件数、`scope: work/personal`）→ 用户勾选点击「开始学习」→ 通过 SSE 实时推送阶段与文件进度条（loading）→ 写入 `knowledge_sources (scope='work', trust_tier='operator_curated')`。
- **自动记忆严格收口**：仅在实时工作会话与分身帮你解决问题的闭环结果（根因/修复/方案决策/工作文档/会议纪要）中触发异步提炼，加 Write Gate 与脱敏。
- **升级检索**：用 SQLite FTS5 `bm25()` + 精确符号/实体直达 + `knowledge_links` 零 LLM 图谱边 + RRF 替换当前 [db.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/db.ts) 的 JS 线性扫描。

---

## 三、语音模块故障根因 & 高质量实时语音识别深度调研

### 3.1 当前 `spy-ear 意外退出 (code=2)` 的本机实测根因

1. 本机压根不存在 `ear/.venv`，系统 `python3`（3.14.5）内未安装任何语音依赖（`sounddevice` / `sherpa_onnx` / `mlx_whisper` 全空），也未安装 `audiotee` 二进制；
2. [ear.py](file:///Users/bytedance/Documents/aiu-spy/ear/ear.py#L1813) 启动采集失败后置 `partial_shutdown = True` 并 `return 2`，同时 [meeting.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/jobs/meeting.ts#L601) 以 `stdio: 'ignore'` 启动子进程导致真实错误不可见；
3. `mac/build-app.sh` 既未声明 `NSAudioCaptureUsageDescription`，又使用 ad-hoc 签名（`codesign --sign -`），在 macOS 26 上每次重编都会改变 `cdhash` 导致系统音频权限失效。

### 3.2 四大语音方案一手对比（针对 macOS 26.4.1 Apple Silicon + 中英研发会议）

| 方案 | 一手来源 | 中英研发术语准确率 | 流式延迟 | 双轨（我+对方）与说话人区分 | 运维稳定性 & 费用/鉴权 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **豆包大模型流式语音识别 Seed-ASR 2.0**（火山引擎 SAUC V3） | [volcengine.com/docs/6561/1354869](https://www.volcengine.com/docs/6561/1354869)<br>[volcengine.com/docs/6561/1359370](https://www.volcengine.com/docs/6561/1359370)<br>[arxiv.org/abs/2407.04675](https://arxiv.org/abs/2407.04675) | **S+（最强）**：AcLLM 原生中英混排，支持 `corpus.context` 动态上下文 + `boosting_table_id` 研发热词 | **极快（200–500 ms）**：`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async` 仅增量回包 | **极佳**：双单声道 WS 物理隔离我/对方 + `enable_speaker_info: true`（`ssd_version: "200"`）区分对方多参会人 | **极高**（Swift 原生 `URLSessionWebSocketTask`，零 Python）；按量 **~¥1.0/小时**（资源包 ¥0.72–0.93/h，本地 VAD 门控可再省 40%）；需火山 AppID + Token |
| **豆包桌面 App / Codex App 语音** | `openai/codex` `voice.rs` ([github.com/openai/codex](https://github.com/openai/codex))<br>[developers.openai.com/api/docs/guides/realtime-transcription](https://developers.openai.com/api/docs/guides/realtime-transcription)<br>[developers.openai.com/api/docs/deprecations](https://developers.openai.com/api/docs/deprecations) | 不可直接复用：豆包桌面端无本地 ASR API；Codex 走私有 `chatgpt.com/backend-api/transcribe`（OAuth+Cloudflare 拦截且非流式） | OpenAI 官方 `gpt-live-transcribe`（`whisper-1`/`gpt-4o-transcribe` 已于 2026-08 弃用）约 300–600 ms | 需开 2 条 Realtime WS，无内置实时说话人分离 | 需独立付费 OpenAI API Key，双轨未门控约 **$2.04/h（~¥14.7/h，豆包的 7–14 倍）** 且跨境网络风险高 |
| **Qwen3-ASR (`0.6B/1.7B` MLX) & Sherpa-ONNX（Swift）** | [arxiv.org/abs/2601.21337](https://arxiv.org/abs/2601.21337)<br>[github.com/QwenLM/Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR)<br>[github.com/k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | **本地最强（A+ / A-）**：`Qwen3-ASR` 为 LLM 解码器中英混排逼近商业云端；`Sherpa-ONNX` 双语 Zipformer 支持 `hotwords.txt` | **极快**：Qwen3-ASR-0.6B 首字 ~92 ms；Sherpa-ONNX 流式 200–500 ms | **极佳**：双轨本地独立流，100% 离线隐私安全 | **免费开源（Apache-2.0）**；Sherpa-ONNX 可编译为纯 Swift XCFramework 嵌进 `SpyMac.app`（零 Python）；Qwen3-ASR 可通过 MLX 原生跑在 Apple Silicon GPU |
| **Apple 原生 `SpeechAnalyzer`（macOS 26）& WhisperKit** | [WWDC25 Session 277](https://developer.apple.com/videos/play/wwdc2025/277/)<br>[developer.apple.com/documentation/speech/speechanalyzer](https://developer.apple.com/documentation/speech/speechanalyzer)<br>[github.com/argmaxinc/WhisperKit](https://github.com/argmaxinc/WhisperKit) | **C / B（不推荐作为主引擎）**：`SpeechTranscriber` 强制单语种锁定（不支持句内中英混排）；Whisper `large-v3-turbo` 易语种锁定、繁简漂移与静音幻觉 | SpeechAnalyzer 极快；Whisper 滑窗伪流式 1–3 s | 支持双轨 | 零依赖免费，但对中英混排研发会议体验明显不如豆包 Seed-ASR 与 Qwen3-ASR |

### 3.3 macOS 26 原生系统音频采集（彻底淘汰 Python `ear.py` 与外部 `audiotee`）

- 采用 **Core Audio Process Tap**（`CATapDescription` + `AudioHardwareCreateProcessTap`，Apple 官方文档：[capturing-system-audio-with-core-audio-taps](https://developer.apple.com/documentation/coreaudio/capturing-system-audio-with-core-audio-taps)）直接内嵌到现有 Swift 6 `SpyMac.app` 中：
  - 只需 **"System Audio Recording Only"** 权限（`NSAudioCaptureUsageDescription`），**规避 `ScreenCaptureKit` 在 macOS 15/26 上每月的「屏幕录制」反复弹窗与紫点**；
  - 全局 Tap 排除 `SpyMac` 自身 PID（避免 Electron/飞书多 Helper 子进程静态 PID 抓漏问题）；
  - 麦克风用 `AVAudioEngine` 独立抓 `Me` 轨（外放时可选开启 `setVoiceProcessingEnabled(true)` 硬件回声消除），用 `AVAudioConverter` 统一重采样为 16 kHz / 16-bit / mono PCM；
  - 签名改用稳定本地开发证书 + 监控非零 RMS，避免 TCC 静默输出全零 PCM。

### 3.4 专项深挖补充：豆包输入法社区方案 × Codex 0.172.0 实测 × 飞书官方会议纪要闭环

针对用户追加调研的 3 个方向，补充一手源码与本机 `codex 0.172.0` 实测结论：

1. **豆包输入法（`DoubaoIme.app`）与社区项目实查**：
   - **官方无本地 API/SDK**：`DoubaoIme.app` 闭源，离线语音包无对外接口；`Paxxs/Doubao-ime-hammerspoon` 等仅做系统输入法切换。
   - **社区确有逆向封装**：macOS 端私有协议 [`nomoat/free-asr`](https://github.com/nomoat/free-asr)（逆向 `DoubaoIme.app` v1.0.2 WebSocket + Protobuf）、Android 端虚拟设备注册 [`starccy/doubaoime-asr`](https://github.com/starccy/doubaoime-asr)（以及 `EvanDbg/doubao-ime-win`、`meteor-ioi/doubao-ime-mac`、`lilong7676/doubao-murmur` 等）。
   - **技术与合规双重不适合做会议主引擎**：
     - 协议面向**单人短按听写（<60s）**：仅单声道、无说话人分离（diarization）、依赖 `FinishSession` 触发二遍纠错；长流会遇隐式静默断流、~6.4× 速率限流、空 FINAL 包，需要自行切段拼接。
     - **风控与合规红线**：伪造匿名 `device_id` / 硬编码 `appkey` / 伪装安卓包名，所有上游仓库均显式声明「仅供学习研究，严禁用于生产环境」，随时可能被 403/封禁，**我们不应基于非官方逆向协议构建生产能力**。
2. **Codex 语音模块（本机 `codex-cli 0.172.0` 实测）**：
   - TUI 听写模块（`voice.rs` / `voice_transcription`）已于 `v0.118.0` 上游移除（[#16404](https://github.com/openai/codex/issues/16404)），本机 `codex 0.172.0` 二进制内 `0` 命中；Desktop 端 `Ctrl+M` 听写闭源在桌面端内部。
   - `codex app-server` 的实验性 `thread/realtime/*` 在本机直接用你的 ChatGPT Pro 账号实测，立即报错拒绝：`realtime conversation requires API key auth`；且上游明确**无纯转写模式**（[#59723](https://github.com/openai/codex/issues/59723)），推入音频会自动触发对话回复与后台 Codex 任务。
   - **结论**：Codex 语音模块不能用于会议 ASR；但隔离 `CODEX_HOME` 后的 Codex 文本模型非常适合做「转写稿 → 结构化纪要与行动项」的后处理。
3. **最优合规两段式方案：「原生本地实时字幕 + 飞书官方会议纪要（`lark-vc` / `lark-minutes`）」**：
   - **会中实时层（低延迟 HUD 提词）**：`SpyMac.app` 用 macOS 26 原生 **Core Audio Process Tap + AVAudioEngine** 抓双轨 PCM 并同步落盘本地录音；实时转写默认用**免费零 Key 的开源本地引擎**（**Sherpa-ONNX** 纯 Swift 嵌进 App，或 **Qwen3-ASR MLX** 跑在 Apple Silicon GPU），同时预留**官方火山引擎 Seed-ASR 2.0 WebSocket** 开关（有官方 AppID+Token 时可一键切到 S+ 云端流式识别）。
   - **会后纪要层（最高质量「会议纪要能力」，已安装 `lark-cli` 现成能力）**：
     - **飞书视频会议**：会后自动通过官方 `lark-cli vc +search` / `vc +notes` / `vc meeting get --with-participants` 直接拉取**飞书官方逐字稿（带真实同事姓名说话人！）+ 智能纪要 + 待办 + 参会人**，零本地识别误差；
     - **非飞书会议（Zoom / 腾讯会议 / 线下录音）**：会后自动把 `SpyMac.app` 录制的本地音轨通过官方 `lark-cli drive +upload` → `lark-cli minutes +upload` → `lark-cli vc +notes --minute-tokens` 生成**飞书官方妙记**（直接白嫖字节最顶级的官方 Seed-ASR + 说话人分离 + 章节总结 + 待办！），并自动回流写入 GBrain 工作记忆与待办卡片。
