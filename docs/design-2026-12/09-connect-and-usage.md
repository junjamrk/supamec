# 09 接入与阅读：技术方案

> 2026-12-23：[12-direction.md](12-direction.md) 取代了本文的四级阅读（Q57、Q58、Q65、Q68）、只显示安装命令（Q48），以及由产品直接调用提供方的部分。两者不一致时以 12 为准。

状态：2026-12-20。接入部分（第 3 节）按建议值执行，产品负责人未逐条表态。阅读与用量部分（第 4 节）经当天四轮问答由产品负责人逐条确认，取代了本文件上午的版本（"到达不花 Token、到顶即停、群里没对着本人的只存不算"已全部作废）。

产品负责人的两点要求：

1. 像 Orca 那样自动探测本机的 CLI，像 Cindy 和 Orca 那样接入各种模型提供方，合成我们自己的做法。
2. 用户对 Token 敏感，但我们是个人超级助手，来源会越来越多。不读就等于砍掉核心能力，和别人没有区别。

标注约定：**已跑** = 我在本机运行并看到结果；**已读** = 我读了源码或文档原文；**调研** = 子代理的报告，我只抽查了个别条目；**未核实** = 只有搜索摘录或推断。本文所有来自网页的事实都只是搜索摘录，没有打开过原页面。

## 1. 现状

### 1.1 接入（已跑，全新隔离状态启动真实 Core）

| 项 | 结果 |
|---|---|
| 本机的 CLI | `claude`、`codex` 都在 `~/.local/bin`，`claude auth status` 与 `codex login status` 都报告已登录 |
| Core 认出的程序 | 0 个。`acp` 不可用（缺 "acp agent command"） |
| 内置启动预设 | 22 个（`core/runtime/acp-launch.ts`，改编自 Orca），没有 Claude Code 和 Codex，因为这两个 CLI 自己不说 ACP |
| 模型提供方 | 4 个模板（openai、anthropic、openrouter、ollama），全部没有密钥 |
| 怎么接入 | 手改 `~/.mec/config.json` 的 `runtime.acpAgents` 和 `~/.mec/providers.json`，或设环境变量。没有新增接口，网页"模型"页只能重新加载 |
| 密钥 | 可以明文写进 `providers.json` 的 `apiKey`；也支持环境变量和"用一条命令读取"（`core/model/router/discovery.ts:101`） |
| 模型列表与测试 | 不拉取模型列表，不测试密钥（`core/model/router.ts:250`） |
| 登录 shell 的 PATH | Mac 应用启动 Core 时已经取了（`BundledCore.swift:184`）；用 `npm start` 启动时没有 |
| 运行时登记 | 启动时按配置登记一次（`core/bootstrap/wiring.ts:331-336`）；登记表支持运行中增删（`core/runtime/adapter.ts:440,448`） |
| 两个 CLI 的单次模式 | `claude -p` 支持 `--system-prompt`、`--tools ""`、`--json-schema`、`--model`；`codex exec` 支持 `--output-schema`、`--ephemeral`、`-m`（已读帮助，未运行） |

### 1.2 不经本人要求就调模型的地方（调研，抽查五处属实）

| 调用 | 触发 | 是否合并 | 现有的拦截 |
|---|---|---|---|
| 聊天分诊 | 每条通路攒够 40 条，或最后一条之后 120 秒 | 是 | 静音；只取私聊、@所有人和卡片；判定缓存 |
| 会话入站判定与起草（`core/sessions/inbound.ts:64-73`） | 每条真人消息 | 否 | 静音；等级为只看；群里没 @本人；本人自己发的 |
| 房间旁听判定 | 被旁听的房间，15 秒或 20 条 | 是 | 旁听授权 |
| 回复链分类（`unified-loops.ts:216`） | 每条带 `replyTo` 的非本人消息 | 否 | 没有静音检查，没有预算 |
| 转发关联 | 回复链指向转发消息 | 否 | 只在这种情况 |
| 线索抽取 | 感知入库 | 否 | 每天 100 次 |
| 每日签到 | 每分钟扫描 | 每个空闲项一次 | 扫描自身的规则 |
| 简报、四处看看 | 定时 | — | 默认本地拼装，不调模型 |
| 夜间整理大脑 | 每天 03:00 | — | 最少间隔 8 小时 |

其余事实：

- **读群里没对着本人的消息，开关已经有**：`wideIntake`（`core/derive/chat-worker.ts:691`，已读），打开后分诊会把这类消息也选进批次。生产里从没打开过。
- **判断散落在至少七处**，各写各的自由格式提示（`purpose: 'classify'`，见 `chat-intake.ts:85`、`thread-classification.ts:66`、`perception/judge.ts:98`、`perception-bridge-helpers.ts:219`、`intent-router.ts:396`、`adaptive-plan.ts:175`、`style-learner.ts:545`）。
- **预算**：每天 2,000 次、800 万 Token，分诊与幕僚共用（`core/model/router.ts:142-162`）。只在内存里。到顶后悄悄退回本地规则，不告诉本人。
- **记账**：没有落库。HTTP 通道的用量按字符数除以 3 估算。
- **历史**：安装来源时把最近 14 天（飞书 90 天）交给分诊（`chat-worker.ts:138`）。
- **同一条私聊可能被判两次**：会话入站与分诊的缓存范围不同。
- **拖入资料不调模型**：切块和索引都在本地。
- **后台调用不能走 ACP 程序**：只接受模型路由（`core/bootstrap/main-worker.ts:27`）。

### 1.3 这台 Mac 上的本机能力（已跑）

- 系统自带句向量：中文每秒约 220 条。产品负责人已决定**判断不用嵌入相似度**，这里只作记录。
- 苹果自带的本机语言模型：报告"设备不符合条件"。不能依赖。

## 2. 参考做法

### 2.1 Orca：探测 CLI（调研）

- 一张约 48 行的表，每行写明探测哪个命令、怎么启动。
- 顺序：PATH → 固定安装目录 → 用户填的路径。启动登录 shell（`$SHELL -ilc`）取真实 PATH，10 秒超时。
- 版本在启动任务时才查，部分程序有最低版本。结果有缓存，刷新能发现新装的 CLI。
- 界面：探测到的排前面，其余标"未安装"并给安装链接。
- Claude Code 走 Claude Agent SDK，Codex 走它自带的 app-server，其余约 25 个走 ACP。
- 读订阅剩余额度：Claude、Gemini、Cursor 靠读 CLI 存的凭据去问厂商；Codex 和 Grok 的 CLI 自己能报告。
- 默认往各程序的配置里写钩子，不询问用户。

### 2.2 Cindy：接入提供方（调研）

- 43 个预设：国际与网关 16 个，中国大陆 18 个（智谱、月之暗面、MiniMax、阿里百炼、小米、火山、腾讯云、硅基流动、阶跃、讯飞等），本机 3 个，另有 6 个未归类。
- 贴一个 URL 按 URL 猜协议；能认出本机的 LM Studio、llama.cpp、vLLM、LiteLLM。
- 三步：选提供方 → 连接 → 选模型。能拉模型列表，能测试连接。
- 标题、自动评审这类小任务是精简的直连调用，用小档模型，输出上限 160 Token。订阅登录时它读 CLI 的 `auth.json` 直接调订阅接口。
- 密钥加密后存盘。它管理的本机模型最小也是 4B（3 GB 以上），只用于编码会话。

### 2.3 OpenClaw：省 Token 与决策模型（已读文档，调研源码）

- **省 Token 主要靠不调用**：没 @ 的群消息只存不算，留 50 条等下次被 @ 时带上。它没有硬预算。这套做法我们**不取**，因为它正是"只在被点名时才反应"。
- **决策模型**是它的一个独立角色：给证据和一组问题（选择、打分、是非），每个答案带概率。评分标准随请求发送。
  - 不重试，不悄悄退回聊天模型。失败不能当成"否"。
  - 两种线路格式：OpenAI 的 `POST /v1/decisions`，以及 "System One"（Baseten、OpenRouter、TypeSafe 和开源的 Kev 服务都说它）。
  - 本机分类器 131–747 MB，输入连评分标准不超过 512 Token。它自己的文档说这些不是通用推理器。
  - 文档明说：概率没有校准、不同模型之间不可比；阈值要在有代表性的样本上验证；闸门要先影子运行再调。
  - 没有让普通聊天模型充当决策模型的转接。它记录的六家中国大陆提供方都没有决策或重排接口。

### 2.4 决策模型的现状（未核实，全部来自搜索摘录）

- OpenAI（gpt-6-luna）与谷歌（Gemini Decision）的决策接口报价为每百万输入 Token 0.10 美元，输出不收费，响应 0.1–0.3 秒。Celeris 报价 0.004 美元，Perplexity Decider 0.02 美元。
- 开放权重的有 Baseten 的 elephant-1（9B）与 mammoth-1（27B）、Liquid d1、Kev 等。
- 一份基准里，1B 以下的生成模型和嵌入基线得分 0.28–0.37，8B 模型 0.66。
- 一篇论文称决策模型"快但宽松"：某决策模型只驳回 63% 的错误答案，带推理的模型驳回 94%。
- 中国大陆不在 OpenAI、Anthropic、谷歌 API 的支持地区内。国内小档模型报价很低，智谱的 flash 档列为免费。
- OpenAI 的决策接口要平台密钥，订阅登录不能用。
- **没有找到任何决策模型在中文上的准确率数据。**

### 2.5 取舍

| 来自 | 拿 | 不拿 |
|---|---|---|
| Orca（MIT） | 探测顺序、固定目录表、登录 shell 取 PATH、版本探测、缓存与合并、"未安装"加安装链接 | 不询问就写别的程序的配置；读 CLI 的凭据；自己下载安装程序 |
| Cindy（Apache-2.0） | 全部预设数据、URL 猜协议、认本机服务、三步流程、拉模型列表、小任务用精简调用 | 读 CLI 的 `auth.json`；订阅登录流程；7 万行的模型能力表 |
| OpenClaw（MIT） | 决策接口的形状、两种线路格式、失败不当成"否"、影子运行后再用 | 没 @ 就只存不算；本机小分类器；没有硬上限 |
| 我们自己补 | 让本人的来源充当判断方的转接；判断的硬标准与影子晋升；按来源种类计的上限；到上限时变浅；收据 | — |

## 3. 接入方案

### 3.1 一张程序表

把 `core/runtime/acp-launch.ts` 的预设扩成程序表，一处定义，探测、启动、界面都读它。

```ts
interface ProgramEntry {
  id: string                       // 'codex'、'claude-code'、'opencode' ……
  label: string
  detect: readonly string[]        // 要找的命令，含别名
  acp:                             // 助手干活时怎么用 ACP 跟它说话
    | { kind: 'native'; args: readonly string[]; env?: Record<string, string> }
    | { kind: 'adapter'; command: string; args: readonly string[]; install: string }
  oneShot?: { args: readonly string[]; schemaFlag: string; modelFlag: string }   // 阅读用的单次模式，见 4.4
  loginStatus?: { args: readonly string[]; parse: 'claude-json' | 'exit-code' }
  allowance?: { args: readonly string[] }   // CLI 自己能报告剩余额度时才有
  loginCommand?: string            // 显示给本人复制，不代为执行
  versionArgs?: readonly string[]
  minVersion?: string
  homepage: string
}
```

- Claude Code：`detect: ['claude']`，转接程序 `claude-agent-acp`，状态命令 `claude auth status`（已跑）。
- Codex：`detect: ['codex']`，转接程序 `codex-acp`，状态命令 `codex login status`（已跑）。
- 转接程序的名字与安装方式来自搜索摘录（`@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp`），**未核实**，动手前先读上游确认。
- 现有 22 个预设各成一行。

### 3.2 探测

```ts
type ProgramState = 'ready' | 'signed_out' | 'adapter_missing' | 'too_old' | 'not_installed' | 'unknown'
interface ProgramStatus {
  id: string; label: string; state: ProgramState
  path?: string; version?: string
  canRead: boolean                 // 单次模式可用，能当阅读来源
  action?: { kind: 'install' | 'login' | 'upgrade'; command: string; url?: string }
  checkedAt: number
}
```

- 找命令的顺序：进程 PATH → 登录 shell 的 PATH（Core 不是由 Mac 应用启动时才取，10 秒超时）→ 固定安装目录（只查找）→ 本人填的绝对路径。
- 版本与登录状态各用一条 5 秒超时的命令。只取"是否已登录"，账号、邮箱、路径不存、不上日志。
- 启动时探测一次，打开接入页或点"重新探测"时再探测。结果缓存，并发合并，不设定时器。
- 状态机写在类型里。`unknown` 不拦启动。

### 3.3 登记与默认助手

- `ready` 的程序自动登记到运行时登记表（`acp:<id>`），不改配置文件。状态变了就增删。
- 每个 `ready` 的程序默认有一个助手出现在 Dock，可隐藏。本人没动过的默认助手随程序消失而隐藏，本人改过的保留并标"程序不可用"。
- `runtime.acpAgents` 只留给本人自定义的启动命令。
- 启动前把命令解析成绝对路径。不经包管理器启动，不往别的程序的配置里写任何东西。

### 3.4 模型提供方

- **接口**：新增、修改、删除；拉取模型列表；测试；指定用途。Core 是 `providers.json` 的唯一写入方。
- **密钥**：只进 macOS 钥匙串。`providers.json` 里只留"怎么读"（现有的 `authCommand`）。密钥不出现在文件、数据库、日志和进程参数里。
- **预设**：Cindy 的 43 个全部带上，不删减，中国大陆的都在。保留许可证与声明，标注改动。
- **自定义地址**：贴 URL → 猜协议 → 用 `GET /models` 验证（不花 Token）。
- **本机服务**：打开接入页时探测本机回环端口上的 Ollama、LM Studio、llama.cpp、vLLM、LiteLLM。
- **决策接口**：提供方支持 OpenAI 决策格式或 System One 时，登记为可用的判断方（见 4.3）。
- **测试**：默认只做不花 Token 的 `GET /models`。真正发一次请求是单独的按钮，写明会花一点。
- **两个用途**：本人选"思考用哪个"（幕僚）和"阅读用哪个"（后台）。任何接入的来源都能选。助手各自在设定里选。
- **选定即可信**：把一个来源指定为"阅读"时，界面用一句话说明它会看到你的消息，并把它标为对普通会话可信。本人标为敏感的会话仍只在本机读。

### 3.5 界面

不加新页签，用现有组件：

- **设置与市场 › 助手**：顶部"本机探测到的程序"，每行显示状态和下一步。
- **设置与市场 › 模型**：顶部是用量与收据（4.9），下面是提供方列表、"添加"三步、本机服务、两个用途。
- **幕僚首页**：什么都没接入时出现"还没有接入"卡，接入后消失。
- Mac 端结构、用词、状态、动作与网页一致。

这几处没有经过原型确认。只用现有组件和样式，交付四组截图（中文、英文、深色、1100 宽）供产品负责人过目。

### 3.6 不做

- 不在产品里做 ChatGPT、Claude 等订阅登录。
- 不读取别的程序的登录凭据。CLI 的登录只通过运行 CLI 本身来使用。
- 不自动下载、安装任何程序或模型。
- 不内置任何模型。

## 4. 阅读方案

### 4.1 原则

1. **全部都读。** 每个来源的每条消息，包括群里没对着本人的。
2. **开销可预期。** 本人设上限；到上限时读得浅一些，不会停。
3. **花的每一笔都和它换来的东西一起给本人看。**
4. **判断要过硬标准。** 不用嵌入相似度，不用很小的模型。

### 4.2 四级阅读

| 级 | 对象 | 做什么 | 开销 |
|---|---|---|---|
| 规则 | 每条消息，即时 | 只认事实：静音、本人自己发的、完全重复、明确 @本人 | 无 |
| 判断 | 每条消息，几秒到几十秒 | 一组带类型的问题：需要本人吗、值得知道吗、是承诺吗、多急、和哪件已有的事是同一件 | 小批合并，一次调用答多条 |
| 摘读 | 每个会话，按窗口 | 读出五样东西：牵涉本人的待办与承诺；决定、期限、变化；画布上的关联；人与项目的知识；简报里的一行 | 每个窗口一次调用 |
| 精读 | 对着本人的，或前两级标出来的 | 草稿、依据、跨来源关联 | 每项一次调用 |

- 判断把"需要本人"的立刻交给精读，其余等摘读。
- 同一条消息只判一次，不分调用方。
- 草稿只给对着本人的消息。
- 外发闸门、红线、撤回窗口全部不变。

### 4.3 判断：一个带类型的接口

所有后台判断走同一个接口，替换 1.2 里散落的自由格式提示。形状取自 OpenClaw（MIT）：

```ts
type Question =
  | { type: 'boolean'; instructions?: string; criteria: { true: string; false: string } }
  | { type: 'choice'; instructions?: string; criteria: Record<string, string> }      // 标签 → 说明
  | { type: 'score'; instructions?: string; criteria: readonly string[] }            // 从低到高的锚点

interface DecisionRequest {
  purpose: JudgmentKind
  rubricVersion: string
  items: readonly { id: string; evidence: string }[]     // 一次可以带多条消息
  questions: Record<string, Question>
}

type Answer =
  | { type: 'boolean'; probabilityTrue: number }
  | { type: 'choice'; choice: string | null; probabilities: Record<string, number> }
  | { type: 'score'; score: number; probabilities: readonly number[] }

type DecisionResult =
  | { status: 'answered'; judge: string; answers: Record<string /* item id */, Record<string, Answer>>; usage: Usage }
  | { status: 'unavailable'; reason: 'no_reading_source' | 'limit' | 'paused' | 'deadline' | 'invalid_response' | 'provider_error' }

type JudgmentKind = 'needs_owner' | 'worth_knowing' | 'commitment' | 'urgency' | 'same_matter' | 'answered' | 'should_speak'
```

- `unavailable` 永远不当成"否"。拿不到答案的条目进入等待，条件恢复后再判。
- 评分标准写在代码里，带版本号。改了含义就升版本，阈值重新验证。

**谁来判**（判断方），按本人有什么来定：

| 本人有 | 判断方 |
|---|---|
| 带决策接口的平台密钥（OpenAI、谷歌、OpenRouter、Baseten 等） | 专用决策模型，走它们的原生格式 |
| 国内或其他普通 API（DeepSeek、通义、豆包、智谱等） | 该提供方的小档聊天模型，由我们的转接包成决策接口：固定系统提示，结构化输出，一次答多条 |
| 只有 CLI 订阅 | CLI 的单次模式（4.4），同样由转接包成决策接口 |
| 自己在跑的本机模型服务 | 那个服务（说 System One 的直接用，否则走转接） |

转接是 OpenClaw 没有的那一块，也是让订阅用户和中国大陆用户都能用上的关键。转接拿不到真实概率时，如实给出"没有概率"，不编造；这样的判断方只能回答是非和选择，阈值按 4.5 实测。

### 4.4 订阅：通过 CLI 自己的单次模式

- 阅读用 `claude -p`、`codex exec` 这类单次模式：极简系统提示，不带工具，结构化输出，选小档模型。
- 这是同一个 CLI 的第二种调用方式，只用于阅读。助手干活仍然走 ACP。
- 不读 CLI 的凭据，不调厂商的订阅接口。
- 第一次把订阅指定为阅读来源时，界面说明一次：订阅条款未必涵盖无人值守的调用，由本人决定。
- 剩余额度：CLI 自己能报告的（Codex、Grok）按报告算；不能报告的（Claude Code）按我们自己的调用量算。

### 4.5 标准与晋升

- **标准**：一个判断方要单独做"需要本人"这个判断，必须在 100 条真正需要本人的消息里判出至少 99 条，并且标出来的每 5 条里至多 1 条是误报。其他判断各有自己的门槛，写在同一张表里。
- **怎么量**：一套中英文测试集，加上本人自己的流量。本人流量上的参照是本人接入的最强模型，以及本人事后实际处理或忽略了什么。
- **起步**：每类判断先用本人负担得起的最强判断方。
- **晋升**：便宜的判断方先影子运行——在抽样上跟着判，但不作数。达标后才接手这一类判断。
- **撤下**：接手后继续抽样对照，掉到门槛以下自动撤下，换回上一档。
- 机制沿用 Core 已有的技能晋升（配对回放、达标才生效、可回滚）。
- 晋升与撤下都写进学习动态。

### 4.6 来源与上限

| 来源种类 | 上限的单位 | 默认 |
|---|---|---|
| 按量计费的密钥 | 每天的 Token | 50 万 |
| CLI 订阅 | 它的用量窗口的份额，始终给本人自己的会话留出余量 | 10% |
| 本机 | 不设上限 | — |

- 默认值是起步值，没有真实用量支撑，要按实测调整。
- 首次接入不设确认步骤：直接开始，同时显示估算和收据，本人可以调。
- 一个总开关："暂停阅读"。

### 4.7 到上限时：变浅，不停

1. 精读先停：不再起草，卡片照常出现但没有草稿。
2. 摘读变慢：窗口变大，间隔变长。
3. 判断保留一份（上限的 25%），整天都能判"需要本人"。
4. 连这一份也用完：只剩规则，界面明说"今天只按规则处理"。

每一步都告诉本人现在读到哪一级。本人可以调高上限，或等第二天。条目等待而不丢弃，恢复后补上。

### 4.8 深度由幕僚分配

- 本人只设上限。每个会话读多深、摘读多勤，由幕僚按过去的收获来分：本人处理过从这里找到的事吗、涉及本人在意的人和项目吗、最近活跃吗。
- 一直没有收获的会话自动读得浅一些；有收获的读得勤一些。
- 本人可以把某个会话钉在某一级。
- 变动写进简报。阅读深度不向外发任何东西，所以自动调整不违背"提高自主等级只能建议"。

### 4.9 记账与收据

每次模型调用落一行，重启保留：

```ts
interface UsageRecord {
  at: number; owner: string
  origin: 'owner' | 'reading'
  stage?: 'judge' | 'digest' | 'deep' | 'history'
  purpose: string                    // JudgmentKind、'digest'、'reply_draft'、'chief'、'assistant'……
  sourceKind: 'metered' | 'subscription' | 'local'
  provider: string; model: string; program?: string
  source?: string; session?: string
  input: number; output: number; cached: number
  measured: boolean                  // false = 估算，或程序没有报告
  costUsd?: number
}
```

- 用真实用量；没有才估算并标明。CLI 没报告就记"未报告"。
- **收据**（设置与市场 › 模型，顶部）：按来源，"读了 1,240 条，为你找到 3 件事和 1 个期限，花了多少"。今天与近 7 天，可按级、按模型看。
- **安装来源前**：显示估算，用本机已有的平均值算，没有数据时用起步值并注明。
- **简报**：每天一行用量；到上限变浅时占一行。

### 4.10 历史

安装来源时历史全部入库、可搜索，这一步不调模型。判断与摘读逐步进行，从新到旧，用单独的额度（默认每天 10 万 Token 或窗口的 2%），不挤占当天的阅读。精读只做仍然没了结的事。进度看得见。

### 4.11 快慢

- 判断方答得快的（决策接口）：需要本人的几秒内出现。
- 走 CLI 单次模式的：每批要几秒，预期 10–30 秒。
- 其余按摘读的节奏：活跃会话几分钟到一小时，安静的最长一天。
- 明确 @本人的和私聊不等合并，立即送判。

### 4.12 没有阅读来源时

只跑规则，不做任何判断。幕僚首页和来源行明说"还没有指定阅读用的来源"。

### 4.13 定时的事

- 简报、四处看看：维持默认不调模型。
- 本人改过指令的自动任务：显示每次运行的平均用量；没有新内容时不调模型。
- 夜间整理大脑：大脑自上次以来没有变化就不调模型。
- 每日签到：算在阅读的上限里。

## 5. 分步与验收

| 步 | 内容 | 验收（在隔离状态上驱动真实产品能看到什么） | 状态 |
|---|---|---|---|
| C1 程序 | 程序表、探测、登记、默认助手 | 临时 PATH 上放夹具程序：全新状态、不改任何文件，接口列出它为可用，Dock 里出现它的助手并能跑完一次任务。去掉转接程序 → 显示缺什么和安装命令。状态命令报未登录 → 显示登录命令。新放入一个程序后重新探测 → 出现。日志和证据里没有账号信息 | 通过（[Web 任务与重启](../../.audit/connect-reading/final-web-dock.log)、[Mac 任务与账本](../../.audit/connect-reading/final-dock.log)、[探测边界](../../.audit/connect-reading/review-units/discovery.log)） |
| C2 提供方 | 增删改、钥匙串、全部预设、模型列表、测试、两个用途、选定即可信 | 网页上给本机夹具提供方走完三步，指定为阅读来源时出现那一句说明。状态目录、数据库、日志、进程列表里搜不到密钥。删除后钥匙串条目消失。预设 43 个都在。测试全程不碰登录钥匙串 | 通过（[Web 三步与取消](../../.audit/connect-reading/seal-web-removal.log)、[Mac 取消与移除](../../.audit/connect-reading/seal-mac-removal.log)、[43 个预设](../../.audit/connect-reading/review-units/catalog.log)、[钥匙串与删除](../../.audit/connect-reading/review-units/connections.log)、[进程参数](../../.audit/connect-reading/review-units/keychain.log)、[回显隔离](../../.audit/connect-reading/review-units/secret-stream.log)） |
| C3 首次接入 | 幕僚首页的接入卡，两端一致 | 全新状态：出现"还没有接入"卡；各接入一个后卡消失，幕僚能回答一句。Mac 相同 | 通过（[Web 首接](../../.audit/connect-reading/final-web-welcome.log)、[两个固定程序](../../.audit/connect-reading/final-web-connect.log)、[Mac 首接与撤销](../../.audit/connect-reading/seal-mac-removal.log)、[Mac 两个程序](../../.audit/connect-reading/final-dock.log)） |
| R1 记账 | 每次调用落一行，读取接口 | 跑一组已知调用：逐行与汇总相符，重启后仍在，真实用量与估算分开标记 | 通过（[用量与重启](../../.audit/connect-reading/review-units/usage.log)、[ACP](../../.audit/connect-reading/review-units/usage-acp.log)、[93 笔定价](../../.audit/connect-reading/review-units/pricing.log)、[分阶段汇总](../../.audit/connect-reading/review-units/receipts.log)） |
| R2 判断接口与判断方 | 带类型的接口；原生决策格式两种；聊天 API 转接；CLI 单次转接；替换散落的分类调用 | 夹具各一：决策接口、System One、聊天 API、单次 CLI，同一组问题都能答，结果通过同一套校验。判断方不可用时条目等待，不被当成"否"。代码里不再有自由格式的分类提示 | 通过（[统一校验](../../.audit/connect-reading/review-units/codecs.log)、[五条调用路径](../../.audit/connect-reading/review-units/decisions.log)、[持久等待](../../.audit/connect-reading/review-units/wait.log)、[分题恢复](../../.audit/connect-reading/review-units/mixed.log)） |
| R3 标准与晋升 | 测试集、影子运行、晋升与撤下 | 夹具判断方准确率 99.5% → 影子运行后接手；95% → 不接手；接手后降到 97% → 自动撤下。每一步在学习动态里有记录。另有一条命令能让本人拿真实判断方跑测试集 | 通过（仅固定判断方，[配对与路由](../../.audit/connect-reading/review-units/quality.log)、[测量命令](../../.audit/connect-reading/review-units/measure.log)、[门槛](../../.audit/connect-reading/review-units/score.log)） |
| R4 四级阅读 | 全部都读；规则、判断、摘读、精读；一条只判一次 | 100 条没对着本人的群消息：每条都被判断，其中一条"要你签字"几秒内成为待办，一条"发布改到周五"在下一次摘读后出现在画布和简报里，闲聊什么都不产生。同一条私聊只判一次。静音会话零调用。外发安全的全部检查照旧通过 | 通过（[全天回放](../../.audit/connect-reading/review-units/day.log)、[正式合批与十五分钟](../../.audit/connect-reading/review-cadence.log)、[错过窗口与重启](../../.audit/connect-reading/review-overdue.log)、[跨页确认](../../.audit/connect-reading/review-units/window.log)、[付费后引用](../../.audit/connect-reading/review-units/window-references.log)、[撤权与恢复](../../.audit/connect-reading/review-recovery.log)、[四种静音时机](../../.audit/connect-reading/review-units/window-mute.log)、[来源与线索](../../.audit/connect-reading/review-units/artifacts.log)、[网页简报](../../.audit/connect-reading/final-web-clues.log)、[Mac 简报](../../.audit/connect-reading/seal-mac-detail.log)、[草稿边界](../../.audit/connect-reading/review-units/draft-guards.log)、[回声与晚到回执](../../.audit/connect-reading/review-units/echo.log)、[逐条和区间查验](../../.audit/connect-reading/review-units/slack-reading.log)、[来源请求计数](../../.audit/connect-reading/complete-0.log)、[跨来源修订](../../.audit/connect-reading/review-units/revisions.log)、[连续修改和已发布待办](../../.audit/connect-reading/review-units/revision-live.log)、[单次晚改](../../.audit/connect-reading/complete-later-edit.log)、[卡片预览](../../.audit/connect-reading/complete-late-preview.log)、[重连修订](../../.audit/connect-reading/complete-fast-revision.log)、[原编号重送](../../.audit/connect-reading/complete-resent.log)、[付费后两次修改](../../.audit/connect-reading/complete-reconnect.log)、[无修改标记](../../.audit/connect-reading/complete-same.log)、[七条安全回归](../../.audit/connect-reading/review-guards.log)） |
| R5 上限与变浅 | 按来源种类计的上限、判断保留份、暂停 | 把上限调小：依次看到精读停、摘读变慢、判断继续；再用完 → 只剩规则，界面写明。每一步有提示，条目等待，调高后补上且不重复。本人与幕僚对话不受影响 | 通过（[逐级恢复](../../.audit/connect-reading/review-units/limits.log)、[异常报量](../../.audit/connect-reading/review-units/excess.log)、[Web 超预留](../../.audit/connect-reading/excess-web-all.log)、[Mac 超预留](../../.audit/connect-reading/excess-mac-all.log)、[并发与跨日](../../.audit/connect-reading/review-units/reservations.log)、[重启份额](../../.audit/connect-reading/review-units/share-settings.log)、[Web](../../.audit/connect-reading/final-detail-receipts.log)、[Mac](../../.audit/connect-reading/seal-mac-detail.log)） |
| R6 深度分配 | 幕僚按收获分配深度，可钉住 | 两个夹具会话，一个持续有收获，一个只有闲聊：几轮后前者摘读更勤，后者更疏，简报里有一行说明。钉住后不再变 | 通过（[双会话与固定](../../.audit/connect-reading/review-units/depth.log)、[简报归属](../../.audit/connect-reading/review-units/brief-notes.log)、[并发](../../.audit/connect-reading/review-units/depth-flight.log)、[旁听限制](../../.audit/connect-reading/review-units/ambient-depth.log)） |
| R7 历史与估算 | 历史逐步读，单独额度；安装前估算 | 安装带 14 天历史的夹具来源：当天的阅读不受影响，历史从新到旧推进，进度可见。安装确认里的估算与随后一天的实际用量相差不超过一半 | 通过（[历史与当天](../../.audit/connect-reading/review-units/history.log)、[更长历史](../../.audit/connect-reading/review-units/history-long.log)、[逐条时间](../../.audit/connect-reading/review-archive-time.log)、[估算](../../.audit/connect-reading/review-units/estimate.log)、[分页](../../.audit/connect-reading/review-units/history-packs.log)、[Web 确认](../../.audit/connect-reading/final-web-welcome.log)、[Mac 进度](../../.audit/connect-reading/final-mac-review.log)） |
| R8 收据与可见 | 模型页的收据、估算、提示、简报一行，两端一致 | 网页与 Mac 的数字与接口一致；每个来源一行"读了多少、找到什么、花了多少"；变浅时各有提示 | 通过（[接口](../../.audit/connect-reading/review-units/receipts.log)、[Web](../../.audit/connect-reading/final-detail-receipts.log)、[Mac](../../.audit/connect-reading/seal-mac-detail.log)、[Web 简报](../../.audit/connect-reading/review-web.log)、[简报刷新和键盘](../../.audit/connect-reading/review-brief-focus.log)、[Mac 简报](../../.audit/connect-reading/review-mac.log)） |

## 6. 复用与许可

| 来自 | 文件 | 许可 |
|---|---|---|
| Orca | `src/shared/shell/command-resolution/system-cli-install-dirs.ts`、`src/main/startup/shell-environment/`、`src/main/agent-launch/preflight/agent-cli-version-probe.ts` | MIT，保留版权声明 |
| Cindy | `packages/model-providers/catalog/providers.json`（预设）、`src/providerProtocolProbe.ts`、`src/providerDetection.ts` | Apache-2.0，带 LICENSE 与 NOTICE，标注改动。`packages/model-compat/` 另有许可，不取 |
| OpenClaw | `src/decisions/`（`input-types.ts`、`types.ts`、`validation.ts`、`openai-codec.ts`、`systemone-codec.ts`）、`docs/concepts/decision-models.md` | MIT，保留版权声明 |

复制前在各仓库重新确认许可证。克隆到仓库外的临时目录，只读，不运行、不安装。

## 7. 决定

### 7.1 接入：先按建议执行（产品负责人未逐条表态）

| 编号 | 取舍 |
|---|---|
| Q47 | Claude Code 与 Codex 的助手走官方 ACP 转接程序 |
| Q48 | 转接程序由本人安装，产品只显示命令 |
| Q49 | 探测到且可用的程序自动成为 Dock 里的助手，可隐藏 |
| Q50 | 密钥只进系统钥匙串 |
| Q51 | 不做订阅登录，不读别的程序的凭据 |
| Q56 | 测试提供方默认不花 Token |

Q52–Q55（群里没对着本人的只存不算、到顶即停、只处理 24 小时历史、后台不用订阅）已作废，由下面的决定取代。

### 7.2 阅读：产品负责人已确认（2026-12-20）

| 编号 | 决定 |
|---|---|
| Q57 | 用户反感的是意外和浪费，不是花费本身。原则改为：全部都读，开销可预期，每一笔和它换来的东西一起给本人看 |
| Q58 | 每个来源的每条消息都读，包括群里没对着本人的 |
| Q59 | 阅读要产出五样东西（见 4.2）。草稿只给对着本人的 |
| Q60 | 面向各种用户：CLI 订阅、直接用国内 API 的、有平台密钥的、跑本机模型的。任何接入的来源都能负责阅读，上限按来源种类计 |
| Q61 | 订阅只通过 CLI 自己的单次模式使用；保留"不读别的程序的凭据" |
| Q62 | 没有把握的会话只交给本机或本人标为可信的来源；指定为阅读来源即视为对普通会话可信 |
| Q63 | 所有后台判断走一个带类型的决策接口。判断不用嵌入相似度，不用很小的模型；规则只认事实 |
| Q64 | 标准：需要本人的 100 条里至少判出 99 条，误报不超过五分之一。先用最强的判断方，便宜的要在影子运行里达标才接手，掉下来自动撤下 |
| Q65 | 四级阅读：规则、判断、摘读、精读 |
| Q66 | 到上限时变浅，不停。判断保留一份；全用完只剩规则并说明 |
| Q67 | 本人只设上限，幕僚分配每个会话的深度，本人可以钉住 |
| Q68 | 需要本人的几秒到几十秒内出现，其余按摘读的节奏 |
| Q69 | 历史全部入库；判断与摘读逐步进行，从新到旧，单独的额度 |
| Q70 | 首次接入不设确认步骤，在默认上限下直接开始 |
| Q71 | 收据：按来源显示读了多少、找到什么、花了多少 |
| Q72 | 提供方预设不删减，含中国大陆的 |
| Q73 | 没有阅读来源时只跑规则，并说明 |

Q66 的"判断保留一份"、Q69 的"历史不再免费略读"、Q68 里订阅用户的 10–30 秒，是几条回答相遇时我做的取舍，已在回放里向产品负责人说明。

## 8. 风险与未核实

- **没有任何判断方在中文消息上达标的证据。** 标准能不能达到，要用真实模型和真实消息量出来。这一步只有产品负责人能做。
- 所有开销数字都是在假定的消息量上估的。
- 订阅条款是否涵盖无人值守的调用没有核实；第三方报道对 Anthropic 的说法偏否定。
- 转接拿不到真实概率的判断方，阈值只能靠实测；可能达不到 99%。
- 走 CLI 单次模式的每批延迟、对本人自己会话额度的影响，没有量过。
- 两个 ACP 转接程序的名字、安装方式、协议版本只见过搜索摘录，没有运行过。
- 用真实的 Codex 或 Claude Code 跑一次任务，至今没有人做过。
- 2.4 节的价格、延迟、基准全部来自搜索摘录。
- 1.2 表里以下几项是推断：夜间整理在大脑没变时是否跳过模型、签到扫描的空闲规则、哪些房间会被旁听、Slack 是否设置了历史窗口。
