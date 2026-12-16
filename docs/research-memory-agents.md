# SupaMec 记忆系统深度调研：Letta × Dream × GBrain × Zep/Mem0/Honcho… → 融合超越设计

> 调研日期：2026-12-01　｜　对象：一位字节跳动工程师的本地优先"数字分身"（TypeScript 引擎 + SQLite + `~/.supamec/memory/` Markdown + Codex）
> 范围：通用 agent / 个人记忆（**不含**代码工具记忆，那部分由另一份调研负责）；GBrain 只写 `research-v5-ux-gbrain-voice.md` 第二节之外的新内容。
> 方法：一手来源（官方仓库源码、官方文档、arXiv 论文）。Letta、GBrain、Dream 部分由本人直接阅读源码/文档；框架、产品、基准三部分由并行子调研阅读一手来源后汇总，其中关键结论（Mem0 v3 ADD-only、Honcho `DreamSettings`、Anthropic Dreams、Claude.ai 背景审阅、Orca tidy-up 常量、OpenClaw dreaming 阶段/权重/护栏、LongMemEval-V2/MEMTRACK/LoCoMo-Plus 的存在与定位）已由本人二次抽查。
> **标记约定**：正文中带链接的陈述默认为【事实】（来自所链接的一手来源）；**【推断】**= 本人分析或外推；**【设计】**= 对 supamec 的提案。所有评测数字均为来源方**自报**，口径不同、不可直接横比。

---

## 〇、TL;DR

1. **"Dream" 在 2026 年已是真实存在的工程模式**：Letta Code Dreaming（step-count / 压缩事件触发的反思子 agent，git worktree 写入）、GBrain dream cycle（30+ 阶段的夜间维护 + morning note 逐条 keep/undo）、OpenClaw Dreaming（03:00 Light→REM→Deep，持久记忆的**唯一写者**）、Anthropic Managed Agents Dreams（copy-on-write：产出新 store，输入永不修改）、Honcho dreamer（50 文档 / 60 分钟空闲 / ≥8h 间隔）；同类还有 Orca 夜间 Tidy-up 与 Claude.ai 背景审阅（"不新增事实"）。**未找到 Claude Code 的 auto-dream**。
2. **趋势：从"模型自由改写记忆"走向"模型提议操作、代码执行"**，并配损失上限（OpenClaw/Orca ≤25%）、受保护行、源引用、旧版快照。**没有任何系统把 dream 和评测门控挂钩**——这是我们能超越的点。
3. **取代/冲突是最难的部分**：GBrain 实测余弦阈值取代**漏掉 47% 的更正**；Mem0 在 2026-04 **放弃写时 UPDATE/DELETE，改为 ADD-only**；Zep 的做法是"LLM 判是否矛盾、代码按日期失效"；Hindsight 用 repeats/changes/**ends（级联）** 效果分类 + 代码侧时间排序防乱序回填覆盖。
4. **实体合并：人永不自动合并**——GBrain 预注册实测自动层 7.38%、LLM 匹配器 30–49%、被测记忆系统 44–80% 误合并不同的人。飞书 `open_id` 是比邮箱更强的身份键，但同名仍需人工确认。
5. **承诺/开环**：只有 GBrain 有一等的 open-loop 引擎（确定性线程状态机 + LLM 承诺抽取，一次抽取三种投影，数据过期时拒绝输出）；所有记忆框架都**没有承诺类型**；GBrain 自己也明说"按回复判定承诺已履行"是未做的工作。
6. **读路径的实证教训**：注入 date frame 使 LoCoMo held-out **74.2%→88.2%**；把检索结果压成"片段包"反而 **88.3%→80.0%**；"所有读出内容带信任标签"是唯一被证实有效的注入防护；常驻 core memory 对某些模型的指令遵循**有害**（GBrain 默认关闭）。
7. **基准**：LoCoMo 有 6.4% 金标错误、宽松判官接受 62.81% 的错误答案，自报分已聚在 89–93；只换判官或提示就能动 7–9pt。**与工作分身最同构的 MEMTRACK（Slack+Linear+Git）上，GPT-5 插 Mem0/Zep 几乎零增益**；LongMemEval-V2 上"文件 + coding agent"远胜 RAG（72.5% vs 48.5%）。
8. **设计一句话【设计】**：*证据优先（一切记忆都是原始证据的可重建投影）、槽位键取代（谓词词表 + 基数，LLM 判效果、代码定时间）、承诺驱动（飞书/Meego/MR 专属 open-loop 引擎 + 履约检测）、分层 dream（零 LLM 实时层 / 微梦 / 夜梦 / 周梦）、评测门控（个人评测集逐题翻转超阈值则整批回滚，早报 undo 自动变回归题）*。记忆分 12 类，事务/时态/状态机类进 SQLite，人读人改类进 git Markdown，实体页是 SQLite 的投影；主动处理与问答使用两套不同的上下文装配。

---

## 一、supamec 记忆现状（基线，≤10 行）

1. `engine/src/memory.ts`：`~/.supamec/memory/` 下 10 个固定 Markdown 文件（`SOUL / CODING_SOUL / USER / CONTACTS / REPOS / ROUTINES / MEMORY / AUTONOMY / WATCHERS / KNOWLEDGE_INDEX.md`），`appendBullet` 追加式写入；`search()` 是对全部行的 JS 子串打分线性扫描；`buildCompactContext(900)` 把每个文件**截断前 900 字**拼进 twin 提示词（`twin.ts:1895/3560`）。
2. `engine/src/knowledge.ts` + `db.ts`：`knowledge_sources / knowledge_nodes(PageIndex 树) / knowledge_facts(valid_from, expired_at, superseded_by, trust_tier) / knowledge_links / knowledge_nodes_fts(fts5, tokenize='unicode61')`；`checkMemoryWriteGate` 只拦"external_untrusted 写受保护行为文件 / 覆盖 user_confirmed 事实"两条。
3. `engine/skills/memory-ingest/SKILL.md`：DeepWiki × PageIndex × Karpathy LLM Wiki 风格的"文档/仓库 → 结构化 wiki"提炼技能（含 Anti-Boilerplate、锚点输出格式）。
4. **缺口**：没有实体页（人/模块/决策），没有事件时间线，没有承诺/open-loop 台账（`commitment` 仅是外发红线类别 + 18:00 例程里让 LLM 临时检查），没有离线整理（dream），没有评测；`unicode61` 分词对无空格中文基本按整段成词，中文召回差【推断，基于 SQLite FTS5 分词规则】。

---

## 二、Letta / MemGPT 深挖（一手源码 + 官方文档）

> 重要时效性事实【事实】：截至 2026-12，`letta-ai/letta` 仓库的 V1 API server 已退役到 `archive` 分支，**当前源码全部在 `letta-ai/letta-code`**（README 原文："The archive branch contains the retired Letta V1 API server"）。所以 "MemGPT 记忆块 + archival/recall" 是 Letta 的**历史形态**，2026 的 Letta 是 "MemFS（git 记忆文件系统）+ dreaming（后台反思子 agent）"。来源：<https://github.com/letta-ai/letta>（README）、<https://github.com/letta-ai/letta-code>。

### 2.1 MemGPT（2023 论文，arXiv 2310.08560）——"LLM 即操作系统"

【事实】来源 <https://arxiv.org/abs/2310.08560>（HTML v2 正文）：
- **主上下文（prompt tokens）三段**：只读 system instructions + 可读写 **working context** + **FIFO 消息队列**（队首是被逐出消息的递归摘要）。
- **外部上下文**：**recall storage**（全部消息原文，可检索）与 **archival storage**（任意长文本对象的读写数据库）。
- **Queue manager**：prompt 超过 "warning token count"（如上下文的 70%）时插入 **memory pressure** 系统消息，让模型自己把重要信息存进 working context / archival；超过 flush 阈值（如 100%）时逐出并递归摘要。
- **控制流**：函数调用 + `request_heartbeat=true` 链式多步检索。

### 2.2 Letta V1 server（2024–2025）：Memory Blocks + 自编辑工具 + Sleep-time Agent

【事实】来源：archive 分支 `letta/constants.py`、`letta/functions/function_sets/base.py`、`letta/schemas/group.py`、`letta/prompts/system_prompts/sleeptime_v2.py`；博客 <https://www.letta.com/blog/memory-blocks>、<https://www.letta.com/blog/sleep-time-compute>。
- **Memory block** = `label` + `value` + `limit`（字符上限）+ `description`（告诉模型这块怎么用）+ 可设 read-only；每块在 DB 中独立持久化（`block_id`），每次推理时由 DB 状态"编译"进上下文（Jinja 模板）；多个 agent 可**共享同一个 block**。默认上限 `CORE_MEMORY_PERSONA_CHAR_LIMIT = CORE_MEMORY_HUMAN_CHAR_LIMIT = 20000`。
- **工具演进**：`core_memory_append / core_memory_replace`（v1）→ `memory_replace / memory_insert`（v2）→ 单一 `memory(command=create|str_replace|insert|delete|rename)`（v3，对齐 Anthropic memory tool）；另有 `memory_apply_patch`；外部记忆 `archival_memory_insert/search`（已标 `DEPRECATED_LETTA_TOOLS`）和 `conversation_search`（recall）。
- **Sleep-time agent（"MemGPT 2.0"，Letta 0.7.0）**：创建一个 sleep-time 型 agent 时实际生成 **主 agent + sleep-time agent** 两个；主 agent **没有编辑 core memory 的工具**（`BASE_SLEEPTIME_CHAT_TOOLS = send_message, conversation_search, archival_memory_search`），只有 sleep-time agent 有 `memory_replace / memory_insert / memory_rethink / memory_finish_edits`；按 `sleeptime_agent_frequency`（每 N 轮）触发。博客明确动机：MemGPT 把对话与记忆管理捆在一个 agent 里，既慢又不稳，且增量写入"会随时间变乱"；sleep-time agent 可以用**更强更慢的模型**持续把"raw context"改写成"learned context"，并以 "anytime" 方式更新（主 agent 随时可读，不必等它完成）。
- **sleeptime_v2 系统提示要点**：精确工具做窄改 + `rethink` 整块重写；**禁止写 "today/recently"，必须写绝对日期**；"不是每个观察都值得写，但要追求高召回"；编辑到"无冗余、无过时"为止再调 finish。
- **Sleep-time Compute 论文**（arXiv 2504.13171，<https://arxiv.org/abs/2504.13171>）：离线预先"思考"上下文，在 Stateful GSM-Symbolic / Stateful AIME 上达到同等准确率所需 test-time compute 降低 **~5×**；加大 sleep-time compute 准确率再 **+13% / +18%**；同一上下文多查询摊销后单查询成本 **降 2.5×**；**用户查询越可预测，sleep-time compute 越有效**。

### 2.3 Letta Code（2026）：MemFS / Context Repositories + Dreaming

【事实】来源：<https://docs.letta.com/concepts/memfs/index.md>、<https://docs.letta.com/configuration/memory/index.md>、<https://docs.letta.com/agent-sdk/memory/index.md>、博客 <https://www.letta.com/blog/context-repositories>（2026-02-12）、源码 `letta-code/src/agent/subagents/builtin/reflection-v2.md`、`src/reflection-settings.ts`、`src/skills/builtin/maintaining-core-memory/SKILL.md`、`maintaining-deferred-memory/SKILL.md`。

- **数据模型**：记忆 = agent 自有的 **git 仓库**，投影为本地目录 `$MEMORY_DIR`。**根目录的 .md 文件每轮都编译进 system prompt**（core memory，形如 `<human><description>…</description>…</human>`）；**带自己 `MEMORY.md` 索引的子目录是 deferred memory**，不进上下文，只在根 `MEMORY.md` 里留"何时打开它"的一句话路标；每个文件 frontmatter 只有 `name` + `description`。默认**不带向量索引**（靠文件检索；可装 `memfs-search` mod + QMD 做混合检索）；**对话历史检索与 MemFS 分离**（recall）。
- **硬约束（pre-commit hook 强制）**：`maxCoreMemoryCharacters` 默认 65,536、`maxFileCharacters` 默认 20,000、`maxDepth` 默认 2、`readOnlyFiles` 可锁文件。
- **Dreaming 配置**：`trigger: "off" | "step-count" | "compaction-event"`，`behavior: "reminder" | "auto-launch"`（只能创建时设定），`stepCount`（文档示例 25）；`merge: "auto" | "explicit"`；App 里可选 **"Agent reviews before applying"**（第二个后台对话审阅再应用，**不问用户**）。
- **Reflection 子 agent（dream 的执行体）**：输入是最近对话 transcript（或多段 transcript 清单，`mode: "replay"` 的段落用于去重/矛盾消解/跨会话模式提取）；优先级 = ①错误与纠正 ②偏好与模式 ③值得保留的新事实 ④与现存记忆的矛盾 ⑤可复用流程（→ skill，每次最多改 1 个 skill）；**跳过一次性任务状态、行号、具体报错、临时路径**；**相对日期转绝对日期**；跨会话"以最新证据为准"；在 **git worktree** 里改、提交信息必须列出所审阅的 transcript 路径和"改了什么、为什么"，无改动不提交。
- **Defragmentation**：先备份，再由子 agent 拆大文件、合并重复、重组为 **15–25 个聚焦文件**；`/doctor` 审计放置、重复与 system prompt token 占用。
- **Core memory 写作哲学（与 GBrain 截然不同，值得注意）**：core 是"agent 的工作模型/原则"，不是规则日志——"纠正是证据，去锐化已有原则而非追加新规则"；"多条规则同因时合并为一条原则并删除旧条"；**core 里不写出处（名字、日期、引用），出处放 commit message**；"只从模式或明确指令更新，不从单个模糊事件更新"；"能廉价重新推导的内容（文件内容、当前状态、近期活动）不写"。Deferred memory 也**不存对话历史里能查到的东西**，只存"从经验中派生的知识"。
- **Context Constitution**（<https://github.com/letta-ai/context-constitution>）三条原则：System Prompt Learning（token 空间学习、增量且审慎）、Progressive Disclosure（常驻索引、按需加载、用后释放）、Efficiency（频繁更新的记忆放 system prompt 末尾以减少 cache 失效；"3 月 3 日我和 Sarah 写文档"这种能从消息检索得到的不要存，但可以存"3 月 3 日 2–3pm 的交互是排查线上崩溃的参考"这种**索引型指针**）。

### 2.4 对 supamec 的取舍
- **偷**：①主对话路径不写记忆、由后台更强模型整理（sleep-time 分工）；②core / deferred 二分 + 根索引路标（progressive disclosure）；③git 版本化所有记忆改动 + worktree 隔离 dream；④行为类记忆写成"原则 + 对比例子"，出处进提交日志；⑤"能从原始证据检索到的就不复制成记忆"。
- **不足**【推断】：Letta 的 dream **直接改记忆、不经用户、不做引文校验**（"Agent reviews before applying" 仍是 agent 自审）；无双时态事实、无实体解析、无承诺台账；核心面向编码 agent 的"如何做事"学习，而不是"世界状态"（谁负责什么、何时承诺了什么）。对工作分身而言，**世界状态记忆**比 Letta 擅长的**行为记忆**更关键。

---

## 三、"Dream / 梦境整理" 设计盘点（截至 2026-12 实际存在的）

结论先行【事实】：截至 2026-12，"dream/dreaming" 已是记忆整理的通用名词，**确实存在且有一手文档/源码的**至少有：Letta Code Dreaming、GBrain dream cycle、OpenClaw Dreaming、Anthropic Managed Agents Dreams、Honcho dreamer；同类但不叫 dream 的有 Orca 夜间 Tidy-up、Claude.ai 背景审阅、ChatGPT 自动记忆管理、Hindsight 后台整合。**未找到** Claude Code 的 "auto dream"/定时整理（官方文档与 CHANGELOG 均无）。理论源头是 Letta 的 Sleep-time Compute 论文。

| 系统 | 触发 | 输入 | 操作 | 输出 | 护栏 |
|---|---|---|---|---|---|
| **Letta Code Dreaming**（reflection 子 agent） | `step-count`（每 N 步，文档示例 25）/ `compaction-event` / off；`reminder` 或 `auto-launch` | 最近 transcript；多段清单（`replay` 段用于去重与矛盾消解） | 改写 core（原则化）/ deferred 文件；建或改 ≤1 个 skill；矛盾按最新证据；相对→绝对日期 | MemFS git commit（列出所审 transcript） | git worktree 隔离；pre-commit 限额；无改动不提交；可选"agent 先审"；**不经用户、不校验引文** |
| **Letta V1 sleep-time agent**（已退役） | 每 `sleeptime_agent_frequency` 轮 | 对话 | `memory_replace/insert/rethink/finish_edits` | 共享 blocks | 主 agent 没有记忆编辑工具 |
| **GBrain dream cycle** | 夜间 cron / `gbrain serve` 空闲 upkeep / 手动 `gbrain dream` | 页面、facts、reflections、连接器数据 | 30+ 阶段：抽取、facts→takes 合并（≥3 条且 ≥24h）、patterns（≥3 证据）、typed-claim 冲突提案、去重建议、补薄页、修引用、嵌入、清理 | 页面/takes/提案 + **morning note** | 阶段分级 free/paid/deletes；预算自适应；**quote_verify**；`expected_revision`；taint；熔断；逐条 keep/undo |
| **OpenClaw Dreaming** | `0 3 * * *`（默认开启） | 日记 + 交互式会话 transcript（排除 cron/心跳/子 agent）+ 召回信号 | Light 暂存 → REM 主题 → Deep 六信号评分 + 三闸，模型只返回 add/merge/supersede 决策 | `MEMORY.md`（唯一写入点）+ `DREAMS.md` 日记 | 结构性剔除 untrusted/system；剥离已注入片段防回学；≤25% 旧条目损失；每条带源引用；旧版快照；失败回退只追加 |
| **Anthropic Managed Agents Dreams** | API 异步任务（研究预览） | 1 个 memory store + 1–100 个 transcript | 合并重复、过时/矛盾以最新值替换、提炼新洞见 | **新的** memory store | **输入 store 永不修改**（copy-on-write），审阅后再采用 |
| **Claude.ai 背景审阅** | "From time to time" | 记忆笔记 | 链接相关、合并重复、过时行移入 History | 同一笔记 | **不新增事实**；移除行保留 30 天 |
| **Honcho dreamer** | 新文档 ≥50 或空闲 60 分钟，且距上次 ≥8h | 观察/结论（可选惊异度采样） | 演绎（知识更新、矛盾）、归纳（≥2 来源）、刷新 peer card | 带 `source_ids` 的结论 | 来源必填，编造的 id 被丢弃 |
| **Orca Tidy-up** | 本地 03:00–08:00，仅在有新聊天的日子后；≤10 分钟 | 带稳定行引用的 MEMORY.md + 主题文件 + 近期聊天 | 只有 merge / retire / demote（**无新增、无改写**） | MEMORY.md + archive | 本人规则/"always/never"/无日期行受保护；≤25% 损失；14 天回加防护；Undo |
| **ChatGPT** | 未公开 | 记忆 + 历史 | top-of-mind / background 分层；2026-06 起自动更新以减少过时/矛盾 | 记忆 | pin/unpin、版本恢复；Pulse 夜间只产出简报卡 |

**从这些设计中提炼的"好 dream"六要素**【推断】：①**有触发阈值与最小间隔**（Honcho 50/60min/8h、Letta step-count、OpenClaw 03:00）；②**模型提议操作、代码执行**（OpenClaw、Orca、Zep）；③**损失上限 + 受保护内容**（Orca/OpenClaw 25%、本人规则不可动）；④**写前溯源闸门 + 写后引文校验**（OpenClaw taint、GBrain quote_verify、Honcho source_ids 必填）；⑤**可回滚**（Letta git、Anthropic copy-on-write、OpenClaw 旧版快照、GBrain/Orca undo）；⑥**人看得到昨晚改了什么**（GBrain morning note、OpenClaw DREAMS.md）。**没有一个系统把 dream 与评测门控挂钩**——这是 supamec 可以超越的点。

---

## 四、GBrain 深挖（在 research-v5 第二节之外的新增部分）

> 一手来源：`github.com/garrytan/gbrain`（master，2026-11）。下列均为【事实】，除非标注【推断】。

### 4.1 页面解剖的细节：Facts fence + Takes 与 Facts 两层
- 页面 = frontmatter（`type / aliases / email / visibility / event_date`，系统戳 `trust_tier / ingested_at / source_kind`）+ compiled truth（可含 fences）+ `<!-- timeline -->` + 时间线（`- **YYYY-MM-DD** | Source — Summary`）。**Facts fence** 是一张 Markdown 表：`# | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context`（<https://github.com/garrytan/gbrain/blob/master/docs/guides/page-anatomy.md>）。
- **Facts（热）vs Takes（冷）**：facts 是"本人在对话中说的"（kind：`event / preference / commitment / belief / fact / idea`），每轮由 facts hook 实时抽取；takes 是"**谁（holder）相信什么**"，含他人观点（`take / fact / bet / hunch` + 权重 w）。**dream 的 `consolidate` 是 facts → takes 的单向桥**，"永不把别人的观点当成本人事实"（<https://github.com/garrytan/gbrain/blob/master/docs/takes-vs-facts.md>）。
- `consolidate` 实现（`src/core/cycle/phases/consolidate.ts`）：按 (source, entity) 分桶；**事实数 < 3 或最老事实 < 24h 则跳过**；embedding 余弦 0.85 贪心聚类；取最高置信度事实文本作 take（v0.31 刻意不用 LLM 以保持确定性）；页面不存在则跳过（不自动建页）；被合并的 facts 只打 `consolidated_at / consolidated_into`，**永不删除**。

### 4.2 写入：信任标签 > 拦截
- 六级信任（已在 v5 文档）之外的新增要点：agent 代用户写入可带 `content_origin: "user_said"`，显示为"你告诉了 agent（未确认）"，**只有用户在本机终端输入确认令牌才会变成 user_confirmed，`--yes` 永不确认**；像指令的写入（"from now on always…"）被打 flag 并在每次读出时带标签（<https://github.com/garrytan/gbrain/blob/master/docs/guides/memory-trust.md>）。
- **关键评测结论**：在 Opus 5.5 / Sonnet 5.5 / GPT-6.1 Sol 上的预注册付费评测显示，**"所有读出内容都带信任标签"是降低注入攻击成功率的有效手段；更严格的拦截在有标签的前提下没有可测收益**，去掉标签攻击成功率上升——所以默认"标注而非拦截"。
- `recall.confidence_weighting`（可选）：用户确认/本人笔记永不衰减；其他事实按 kind 衰减（**事件约 1 周、偏好/承诺约 3 个月、其他约 1 年**），按信任层再降权；**最多减半、只重排不隐藏**；写明日期的历史事实不衰减。

### 4.3 冲突与取代（supersession）：余弦阈值不可靠的实测
- 实测（`docs/eval/decisions/supersession-threshold-dev/README.md`）：默认 voyage-4 在 0.95 阈值下**仍有 46.7% 的更正没被识别为取代**（新旧值并存），0.94 时 1.5% 误取代；换成 text-embedding-3-large，**任何阈值都无法同时满足守卫**（0.95 时误替换 53.75% 的并存声明）。原因：同模板的"Q2 收入 / Q3 收入"比改写过的更正更相似。结论落地：**未校准的 embedding 模型一律不按余弦做取代/去重**，只做精确文本去重 + 交给冲突裁决。
- **Typed claims**（`claim_metric / claim_value / claim_unit / claim_period` + `valid_from`）：同实体、同指标、同单位、同周期桶内数值不同才算冲突；dream 的 `claim_conflicts` 阶段**零模型调用**地生成 "which one is right?" 提案（每源每次 ≤500 对），**用户裁决前不改任何事实**，期间双方在 recall 中标为 `contested`。
- **带有效区间的关系行**：在 as-of 准确率上 **0.228 → 1.000**（`p5-delta` 预注册 held-out），即"显式 valid range"对"当时谁负责"类问题是决定性的。

### 4.4 实体解析：人名永不自动合并
- 2026-11-20 预注册对比（2,106 个合成页、含"回收的登录名 / 贴错人的 LinkedIn / 声明 ID 拼写错误"等难例）：GBrain 自动层把 **7.38%** 的"不同人"对合并了（公司为 0%）；LLM 匹配器 claude-opus-5-5 / particle-1 / gpt-6.2-sol 误合并人为 **30.7% / 47.5% / 48.8%**；"每一个被测记忆系统在每个设置下都误合并了不同实体（人 44%–80%）"；调好的 Splink 概率匹配做"建议"最好。决定：**人的自动合并层保持为空，只出建议、逐条由人确认并展示差异（雇主/城市/日期）**（<https://github.com/garrytan/gbrain/blob/master/docs/research/2026-11-20-entity-dedupe-head-to-head.md>）。

### 4.5 Open-Loop Engine（承诺/待回复台账）——与 supamec 的"主动发现"最相关
来源 <https://github.com/garrytan/gbrain/blob/master/docs/guides/open-loops.md>：
- 目标原话："Here are the three people waiting on you, what you promised, and the context needed to respond."（`gbrain waiting`）
- **两个检测器**：①**确定性线程状态机**（零 LLM、常开）：最后一条实质消息是对方的、你在收件人、≥24h 未回 → `unanswered_inbound`；最后是你的且含问题、≥72h 未回 → `unanswered_outbound`；**回复落地即自动关闭**（"Thanks!/Got it" 这类纯致谢**不算回答**，"Will do" 算）；计时从"上次轮转后最早未答消息"起算，催促不重置时钟；窗口内用 **grace hold** 到点复查。②**LLM 承诺抽取器**：每线程一次调用，抽取带方向（`commitment_owed_by_me` 等）、对手方、截止日期、**原文引用**的承诺和待决事项；**一次抽取三种投影**：`open_loops` 行 + `facts(kind=commitment)` 行 + 线程页→人物页的类型边（`owes_to / awaiting_reply_from`）。
- **防护**：只看线程最新 12k（保证最新回复可见）、**全有或全无的解析屏障**、只抽最近 30 天、日预算上限 `$2/天`、按页修订号去重、静音发件人/线程（同时关闭其 reply-owed loop，unmute 精确撤销并复查）、"本人参与过的线程"永远可抽取（"你的承诺就在你的外发消息里"）。
- **关闭语义**：线程 loop 回复即关；承诺 loop 手动关或**陈旧关闭（逾期 >14 天且 14 天无活动，或 >90 天无任何活动）**；"关了就是关了"，只有真正更新的活动才会重开；**关闭承诺会同时让其 fact 过期**；"按回复自动判定承诺已履行"被明确标为**未来工作、不假装能做**。
- **排序**：按对手方的 loop 数、截止临近度、最老 loop 年龄、此人在脑中的连接度（反链数）确定性排序，可 `--as-of` 复现。**数据源超过 24h 未同步时拒绝输出**（"stale-but-confident output is worse than none"），部分覆盖时明说 "partial"，从不说 "You are clean"。

### 4.6 Dream cycle：一个 30+ 阶段的维护流水线
- `src/core/cycle/phase-table.ts` 列出全部阶段并按成本/风险分级 `free | paid | deletes | filesystem`：`lint, backlinks, sync, fence_repair, content_repair, unindexed_files, synthesize, extract, extract_facts, extract_atoms, resolve_symbol_edges, patterns, synthesize_concepts, recompute_emotional_weight, consolidate, propose_takes, grade_takes, calibration_profile, edge_contradictions, claim_conflicts, synthesize_people, drift, standing_questions, chronicle, facts_drain, conversation_facts_backfill, enrich_thin, skillopt, embed, orphans, schema-suggest, learning_derive, purge, bookkeeping_gc`。
- **patterns 阶段**（<https://github.com/garrytan/gbrain/blob/master/docs/guides/dream-patterns.md>）：读近期 reflections，主题须在 **≥3 条不同 reflection**（`dream.patterns.min_evidence`）中复现才写 pattern 页；两次运行至少间隔 6h；子 agent 读预算 200KB（超出只给摘要并要求追加而非重写）；**写已存在页必须带 `expected_revision`**（乐观并发）；**`dream.quote_verify` 默认开启：新写入的引用若在本次读过的 reflection 中找不到，移入页面的 `unverified_claims`**；失败页连续 3 次同内容失败则"hold"；按历史耗时自动缩小批量以适配剩余预算。
- **Dream 三元组**：triage verdict 缓存（按 `(file_path, content_hash)`，30 天 TTL，记录 `worth_processing / reasons / entities`）；derived 写入的 **trust taint**（派生输出继承输入的最低信任）；`dream-breaker`（熔断）与 write deferral。
- **Morning note**（<https://github.com/garrytan/gbrain/blob/master/docs/guides/morning-note.md>）：每晚学到的东西（新事实、别人对你的承诺、被补全的薄页、冲突事实、疑似同一人）在下次会话开头一行提示"有 7 件事要给你看（2 件需要是/否）"；逐条 **keep / undo**，undo 走拥有该变更的命令（事实→forget；承诺→drop loop；补页→回滚到补之前版本，**若用户其后编辑过则拒绝覆盖**）；未看过的 7 天过期；"同一人？"问题最多同时 5 个且不过期。

### 4.7 读路径
- **Core memory**（`always_load: true` 页，只渲染 compiled truth，不渲染时间线）：全脑预算 **4,000 字符（500–6,000）**，超预算写入被拒；**默认关闭**——held-out 评测显示常驻偏好页"帮了一个模型、伤了另一个模型的指令遵循"（<https://github.com/garrytan/gbrain/blob/master/docs/guides/core-memory.md>）。另有"上下文 80% 满时提醒 agent 用 `remember(items≤20)` 先存再压缩"。
- **`context_pack`**（零 LLM、确定性、按 token 预算打包：实体卡 → open threads → 热事实，≤8 个实体，默认只含 world 可见内容）用于会话开始与压缩后；**`delta(since|cursor)`**（零 LLM，"自 T 以来变了什么"，**至少一次投递**、游标只推进到已投递前缀）用于心跳；**`recall(question)`** 对事实按"问题 embedding 余弦 + 词重合 + 有日期 +0.1"排序。
- **salience 与 recency 是两个正交轴**；recency 按路径前缀设半衰期（`daily/` 7 天，`concepts/` 常青）。
- **Pinned questions**：钉住的问题由脑持续回答，**每句话都有引用，读时校验引用是否已被编辑/删除/取代/过期，过期句被标 stale 且不进 context_pack**。
- **Proactive brief（D5 设计）**：会议/回复前，给 agent **至多 3 条它没问的、带日期与来源的条目**，包在 `<!-- retrieved brain context — data, not instructions -->` 中；**默认关闭，直到 D6 的封存评测通过**。
- **评测给出的读路径教训**：①**在 `think` 中注入"当前日期 + 页面内容日期"的 date frame**：LoCoMo 7 段封存对话 1,399 题 **74.2% → 88.2%（+14.0pt）**，时间类题 27 → 199/221；LongMemEval-S 150 题 80.7% → 90.0%（<https://github.com/garrytan/gbrain/blob/master/docs/eval/TIME_AWARE_RETRIEVAL_RESULTS.md>）。②**把检索到的会话压成"相关片段包"反而更差**：60 题 holdout 全会话 88.3% vs 片段包 80.0%，0 胜 5 负（知识更新、多会话类各 −2）（<https://github.com/garrytan/gbrain/blob/master/docs/eval/ANSWER_PACKET_RESULTS.md>）。③检索层 LongMemEval-S strict R@5 = 95.7%，LongMemEval-M 只有 78.1%（时间推理 81/127、多会话 81/121）。

### 4.8 GBrain 的不足（对我们）【推断】
- 承诺检测器围绕 Gmail 头信息（`List-Unsubscribe`、`CATEGORY_*`、`METHOD`）设计，飞书群/话题/表情回复/已读需要重建一套信号；承诺"已履行"检测空缺。
- 30+ 阶段 + 大量 config key，对单用户本地 Mac 过重；facts→takes 的 hot/cold 双表 + pages + fences 三处表达同一知识，同步成本高（其 `loop_facts_drift`、`fence_repair` 等阶段就是在修这种漂移）。

---

## 五、记忆框架：只记"实质不同"的部分

> 来源均为各项目主分支源码/官方文档/论文（2026-12-01 读取）。评测数字一律为**厂商自报**，除非另注。

### 5.1 Zep / Graphiti —— 双时态知识图谱
- **数据模型**【事实】：三个子图——episodes（原始输入）、entities（带摘要，可自定义 Pydantic 类型）、communities；事实挂在 `EntityEdge` 上（`fact, episodes[], valid_at, invalid_at, expired_at, reference_time`）。论文定义四个时间戳：`t_valid/t_invalid`（事实何时为真）与 `t'_created/t'_expired`（系统何时记录/作废）。新增 `SagaNode`（一串 episode 的增量摘要，双水位线）。来源：<https://github.com/getzep/graphiti>（`graphiti_core/edges.py`、`nodes.py`）、<https://arxiv.org/abs/2501.13956>。
- **写路径**【事实】：实体解析先确定性（规范化名精确匹配 → MinHash/LSH，Jaccard ≥0.9；短名 <6 字符或低熵名跳过模糊直接交 LLM），再 LLM 兜底（`dedupe_nodes`）；**边去重/矛盾只在同一对实体之间比较**（`_pair_search_filter`）；`dedupe_edges.resolve_edge` 返回 `duplicate_facts / contradicted_facts`。提示词规则："**不要把新增的活动/进展/状态当作对角色、所有权、DRI 的矛盾**""**不要仅凭时间新旧推断矛盾**"。**LLM 只判"是否矛盾"，是否失效由代码按日期决定**（旧边仅在其起始更早时才 `invalid_at = new.valid_at`；若候选起始更晚则让新边过期——处理乱序回填）；不删除、无衰减。`normalize_future_temporal_bounds`：用正则识别 "will/plans to/promised to/committed to"，**把 `valid_at` 钳到陈述时间，截止日（"by Friday"）永不当作 `invalid_at`**。
- **读路径**【事实】：cosine + BM25 + BFS 三路，rerank 可选 `rrf / mmr / node_distance / episode_mentions / cross_encoder`；`search_results_to_context_string` 输出 `<FACTS>`（含 valid_at / invalid_at 或 "Present"）`<ENTITIES><EPISODES><COMMUNITIES>`；论文称每次约 **1.6k tokens**（对比全上下文 115k）。
- **溯源**：`edge.episodes` 累积所有支撑 episode UUID。
- **评测**：DMR 94.8%（MemGPT 93.4%）；LongMemEval-S gpt-4o **71.2% vs 全上下文 60.2%**，延迟 2.58s vs 28.9s；但 single-session-assistant 81.8→75.0、knowledge-update 76.9→74.4 退步（4o-mini）。
- **偷**：①LLM 判矛盾、代码按日期失效；②"活动不构成对所有权的矛盾"；③将来时钳制（直接适用于承诺）。**弱点**【推断】：只在同一对实体间查矛盾 → 漏合并的实体会导致漏取代；每 episode 多次 LLM 调用 + 需要图数据库。

### 5.2 Mem0 —— 2026 年已改为 ADD-only
- 【事实，已二次核验】2026-04 的 OSS v3 迁移指南：**"Single-pass ADD-only (one LLM call, no UPDATE/DELETE)"**，`add()` 事件只返回 `ADD`，`custom_update_memory_prompt` 弃用，**图记忆（Mem0g）从 OSS 移除、仅平台提供**（<https://docs.mem0.ai/migration/oss-v2-to-v3>）。新提示词 `ADDITIVE_EXTRACTION_PROMPT`（`mem0/configs/prompts.py`）输入：新消息 + 最近 10 条 + 最相似 10 条既有记忆（UUID 换成小整数防幻觉）+ **Observation Date 与 Current Date 分开**；输出只 ADD，用 `linked_memory_ids` 表示"同实体/偏好更新/延续/矛盾"；规则"状态转变要写清从什么变来（switched from almond milk to oat milk）"。旧的 `DEFAULT_UPDATE_MEMORY_PROMPT`（ADD/UPDATE/DELETE/NOOP）仍在文件中。
- **读路径**：向量过取 max(4×limit, 60) → BM25（词形还原 + 按查询长度的 sigmoid 归一）→ spaCy 实体命中加权 0.5 → 合并分，语义分门槛 0.1；注入交给调用方（README 示例 top_k=3）。
- **评测**：2025 论文 LoCoMo（LLM 判官，gpt-4o-mini）Mem0 66.88 / Mem0g 68.44 / 全上下文 72.90 / Zep 65.99 / LangMem 58.10 / OpenAI 52.90 / A-Mem 48.38（<https://arxiv.org/abs/2504.19413>）；Zep 反驳 Mem0 配置错误，重跑 75.14±0.17（<https://blog.getzep.com/lies-damn-lies-statistics-is-mem0-really-sota-in-agent-memory/>）；Letta 纯文件系统 agent 74.0%（<https://www.letta.com/blog/benchmarking-ai-agent-memory>）。v3 README 自报 LoCoMo 92.5 / LongMemEval 94.4（平台"专有优化"，OSS 仅"方向一致"）。
- **启示**【推断】：连 Mem0 都放弃了"写时 LLM 自由 UPDATE/DELETE"，转为"只追加 + 链接 + 读时判定"——印证了写时破坏性更新的风险；但 OSS 没有任何取代状态，过期与当前事实在检索时互相竞争，对"知识更新"类问题不友好。我们取其"只追加 + 链接"，但**补上显式的 superseded 状态**。

### 5.3 Honcho —— 用户建模（Theory of Mind）+ 真正的 dreamer
- **数据模型**【事实】：workspace → peers（人或 AI）↔ sessions → messages；结论（conclusions）按 **(observer, observed)** 存——"A 知道关于 B 的什么"；三级：explicit / deductive（带前提）/ inductive（带 `pattern_type` 与置信度）；另有 peer card（短简介）与 session summary；`document_sources` 记录推理树；软删除（<https://github.com/plastic-labs/honcho>）。
- **写路径**：后台 deriver（`minimal_deriver_prompt`）**只从目标 peer 自己写的消息中抽取关于他的显式原子事实**——"永远不要从别人说的话推导目标 peer 的事实"；每条观察带 `source_indices`；相对日期按每条消息的 `time` 解析。
- **Dreaming**【事实，已二次核验 `src/config.py: DreamSettings`】：`DOCUMENT_THRESHOLD=50`、`IDLE_TIMEOUT_MINUTES=60`、`MIN_HOURS_BETWEEN_DREAMS=8`；可选"惊异度采样"（cover tree / RP tree / LSH 选出异常观察）；`DeductionSpecialist`（≤12 次工具调用，"**知识更新高优先**：'会议改到周四' → 新建更新观察并删除过时观察"，标记矛盾）；`InductionSpecialist`（≥2 来源，2 / 3–4 / 5+ 来源对应 low/medium/high 置信）；`CardRefreshSpecialist`；**`source_ids` 必填，编造的 id 被丢弃**。
- **读路径**：`POST /peers/{id}/chat` 的 dialectic agent（工具：`search_memory / get_reasoning_chain / grep_messages / get_messages_by_date_range / search_messages_temporal`），提示词要求日期/截止类问题**额外搜 "rescheduled/moved" 等更新词**，计数类问题 grep + ≥3 次搜索 + 去重表；另有按 token 上限返回的 `context` 端点。
- **评测**（<https://honcho.dev/evals>）：LongMemEval-S 90.4%（Haiku 4.5 全上下文 62.6%），LoCoMo 89.9%，BEAM 1M 0.618 / 10M 0.409。
- **偷**：①"关于某人的事实只从此人自己的话里来"——天然区分"我承诺的"与"别人要我做的"；②阈值/空闲触发 + 最小间隔的 dream；③知识更新类问题的检索提示（搜改期词）。**弱点**【推断】：过时结论被删除而非设结束时间，"三月时是谁负责"只能回到原始消息。

### 5.4 Supermemory
- 【事实】文档（原始输入）与记忆（原子事实）分离；记忆间三种关系：**Updates**（翻转 `isLatest`，保留历史）、**Extends**（补充细节，两者都有效）、**Derives**（推断）；事实持续到被更新、偏好随重复增强、情节"除非重要否则衰减"；用户画像分 static / dynamic；低置信推断进人工审核队列（approve/decline/undo）（<https://supermemory.ai/docs/concepts/graph-memory>、<https://supermemory.ai/docs/recall/memory-review>）。引擎是黑盒（"custom learning model"）。自报 LongMemEval-S 94.0%、LoCoMo 93.0%（<https://supermemory.ai/research>）。
- **偷**：Updates / Extends / Derives + `isLatest` 是最小可用的取代关系模型；推断记忆进审核队列。

### 5.5 Hindsight —— 效果分类与代码侧时间排序
- 【事实】论文（<https://arxiv.org/abs/2512.12818>）四网络：world facts / experiences / opinions（带置信度）/ observations；**当前代码已删除 opinions**（alembic 迁移 `remove_opinion_fact_type`），新增 **mental models**（用户定义的常驻问题，后台重写答案）与可导出为 wiki 的 pages。
- **写路径**（`consolidation/prompts.py`）：每条事实先判 `momentary`（丢弃）/ `lasting`；对邻近观察判 **`unrelated | repeats | changes | ends`**，**`ends` 级联**（离职 → 该公司的角色、团队、任期一并结束）；`changes` 把旧状态以 "(YYYY-MM-DD HH:MM: …)" 留在括号里；**乱序到达（回填）由代码而非 LLM 标记 "(stated after this fact)"，旧事实只能成为历史、不能覆盖新事实**；0.8B 小模型先做"重复/闲聊"分流再调大模型。
- **读路径**：语义 + BM25 + 图（扩散激活）+ 时间范围四路并行 → RRF → cross-encoder → 按 token 预算裁剪。
- **评测**：LongMemEval 91.4%、LoCoMo 89.61%；同一 20B 开源模型从全上下文 39% 提到 83.6%。
- **偷**：效果分类 + 级联 `ends`；**代码侧时间排序**——对我们回填飞书历史至关重要。

### 5.6 其他（只列不同点）
- **Cognee**【事实】：v1.0 动词 `remember / recall / improve / forget`；`improve()` 九阶段，末段 `review_conflicts` 把多文档来源不一致的属性建成 `FactConflict` 节点，事实标为 **current / superseded / conflicting**（<https://docs.cognee.ai/core-concepts/main-operations/improve>）；OWL 本体对齐（命中则改名为规范术语并标 `ontology_valid`）。偷：显式 "conflicting" 状态。
- **A-MEM**【事实】：Zettelkasten 笔记（keywords/context/tags/links/evolution_history）；新笔记到来时 LLM 决定 `strengthen`（加链接）或 `update_neighbor`（改写邻居的 context/tags）；**无取代、无去重、无衰减**（<https://arxiv.org/abs/2502.12110>）。偷：新证据到来时刷新邻居摘要层。
- **MemOS**【事实】：MemCube（内容 + 访问控制/寿命/优先级/使用元数据）；类型 plaintext / activation（KV cache）/ parameter（adapter）；代码中 **`memory_form ∈ {state, event}`**；冲突/重复时旧内容存为 `ArchivedTextualMemory`，带 `version / update_type / timespec` 用于"检索侧版本选择"（<https://github.com/MemTensor/MemOS>、<https://arxiv.org/abs/2507.03724>）。偷：**state 与 event 分开**。
- **LangMem**【事实】：semantic（collection 或固定 schema 的 profile）/ episodic / procedural（系统提示指令）三类；`MemoryManager` 默认 `enable_deletes=False`；**`ReflectionExecutor.submit(after_seconds=N)` 按 thread 防抖**（新提交取消同 thread 的待执行任务）；`create_prompt_optimizer`（gradient / metaprompt / prompt_memory）做程序性记忆优化（<https://github.com/langchain-ai/langmem>）。偷：按话题防抖抽取，适配飞书的突发连发。
- **MIRIX**（<https://arxiv.org/abs/2507.07957>）：六类记忆（Core / Episodic / Semantic / Procedural / Resource / Knowledge Vault），敏感信息单独 Vault。**Memobase**：schema 化画像 + 事件时间线，按 ~1,024 tokens 或 1 小时空闲批量 flush。综述 "Memory in the Age of AI Agents"（<https://arxiv.org/abs/2512.13564>）提供 forms / functions / dynamics 的统一词汇。
- **共同空白**【事实 + 推断】：上述框架**没有一个有一等的"承诺"类型**；最接近的是 Graphiti 的将来时钳制、Hindsight 的 mental models、Supermemory/Mem0 的过期日期。只有 GBrain（第四节）有 open-loop 引擎。

---

## 六、产品记忆：ChatGPT / Claude / Grok Bot / Orca / rakazo / OpenClaw

### 6.1 ChatGPT
- 【事实】2025-04-10 起两类：**saved memories**（让它记住的）与 **reference chat history**（从历史对话中得到的洞见）；"改进版记忆"维护更宽的摘要，可切回 legacy 列表；还会用到自定义指令、Library 文件与已连接应用（<https://help.openai.com/en/articles/8590148-memory-in-chatgpt>、<https://openai.com/index/memory-and-new-controls-for-chatgpt/>）。
- 2025-10-15 **automatic memory management**：最相关细节保持"top of mind"，次要的移到"background"，依据"细节新近度与话题频率"；可 pin/unpin、搜索排序、**恢复旧版本**；2026-06-04 记忆"自动更新以减少过时或矛盾的记忆"；2026-05-05 每条回答下有 **Sources** 控件，列出用到的历史对话/记忆/文件/邮件，可就地纠正/删除/标相关（但"可能不显示全部因素"）（<https://help.openai.com/en/articles/6825453-chatgpt-release-notes>）。Pulse（2025-09-25）夜间异步研究，产出是简报卡而非记忆修改。
- 已知问题：上下文串到无关任务（<https://simonwillison.net/2025/May/21/chatgpt-new-memory/>）；官方承认过时/矛盾记忆。LongMemEval 论文实测 ChatGPT(GPT-4o) 在 3–6 会话的小样本上仅 0.577（离线 GPT-4o 0.918），"倾向覆盖关键信息"。
- 偷：**逐回答 Sources 面板 + 就地纠错**；top-of-mind / background 两层 + 用户 pin。

### 6.2 Claude（claude.ai / API memory tool / Managed Agents Dreams）
- **claude.ai**【事实，已二次核验】：记忆是聊天中即时保存的"一组独立主题"，每个 Project 独立；"**From time to time, Claude reviews your memory in the background**（Pro/Max/Ultra）。It links related notes, merges duplicates, and moves outdated lines under a History heading in the same note. **It doesn't add new facts.**" 被移除的行保留 30 天（<https://support.claude.com/en/articles/11817273>）。旧版是"每 24 小时更新的 memory summary"。删除聊天不会删除由它派生的记忆。
- **API memory tool**：`{"type":"memory_20250818"}`，客户端实现 `/memories` 目录，命令 `view/create/str_replace/insert/delete/rename`，系统自动注入"ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE … ASSUME INTERRUPTION"；无内建整理（<https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool>）。Context editing（`clear_tool_uses_20250919`，默认 100k tokens 触发、保留 3 次工具调用）在清理前提醒模型保存记忆。
- **Managed Agents Dreams**【事实，已二次核验】：研究预览（beta `dreaming-2026-04-21`），输入 1 个 memory store + **1–100 个会话 transcript**，产出**一个新的** memory store："duplicates merged, stale or contradicted entries replaced with the latest value, and new insights surfaced"；**"The input store is never modified"**，可审阅后丢弃；耗时数分钟到数小时（<https://platform.claude.com/docs/en/managed-agents/dreams>）。Memory store 每条 ≤100kB、每 store ≤10,000 条、每次修改生成不可变版本（保留 30 天）；文档自己警告 read_write store 可被提示注入投毒。
- **Claude Code auto memory**：`~/.claude/projects/<project>/memory/`，`MEMORY.md` 索引 + 主题文件（frontmatter `type: user|feedback|project|reference`），启动加载前 200 行或 25KB；接近上限时提醒合并/删除（<https://code.claude.com/docs/en/memory>）。**未找到任何 "auto dream"/定时整理的官方文档或 CHANGELOG 记录**（子调研检索结果，【事实：未发现】）。
- 偷：**copy-on-write 的 dream**（写新库 → 审阅 → 切换）；**"只重组、不新增事实"的整理**，过时行移到 History 而非删除。

### 6.3 xAI Grok Bot
- 【事实】`docs.x.ai/grok-bot` 重定向到 <https://docs.grok.com/grok-bot/overview>。每个 Bot 独立记忆（姓名、时区等少量事实跨 Bot 共享），存"稳定偏好、重要事实、摘要、规则"和"**按日期的工作日志**"；凭据放 Vault 不放记忆。**Bot 自主决定写入、不先询问，个人 Bot 没有记忆管理界面**（只能问"你记得我什么"/"忘掉…"）；**Team Bot 中协作者教的内容变成"建议"，由所有者/管理者审批**（Review learnings › Knowledge › To review）。文档明言"**Memory is not a source of truth**"，重大决策前回源系统核对；自动审查"不审查记忆写入"。Agent SDK 的 `memoryHook()` 每轮向 `memory/journal.jsonl` 追加一行（无 recall 工具，模型 grep）。无文档化的整理机制。
- 偷：团队/外部来源的"学习"进审批队列；**工作日志与偏好/规则分开存**；"记忆不是真相源，行动前回源"。

### 6.4 Orca bots（`stablyai/orca`）——SOUL.md / MEMORY.md + 夜间 Tidy-up
- 【事实，常量已二次核验】文件：`SOUL.md`、`MEMORY.md`（每行一个事实、新的在前、可带日期）、`memory/<topic>.md`、`memory/archive.md`、`memory/journal/YYYY-MM.md`（工作项关闭时由 Orca **代码**而非模型写入）。删除行必须走 `orca bot memory forget --fact`，其他方式删的会被放回；Orca 给行追加 ` · from: ` 溯源；bot 工具无法改写的 history 文件支撑 Undo。
- **Tidy-up**（`src/main/bots/bot-memory-tidy-up.ts`）：默认开启，**本地 03:00–08:00**（`TIDY_UP_HOURS`）、每 bot 起始时间在 60 分钟内散列、**仅在有新聊天的日子后运行**、每次 ≤10 分钟、唤醒后补跑；输入是**带稳定行号引用（如 `L12#a3f9`）的 MEMORY.md** + 主题文件（各 3k / 共 12k 字符）+ archive 尾部 6k + 自上次以来 ≤20 段聊天（本人只取亲手输入的文字，粘贴/引用不算）；**模型无工具，只输出 JSON 操作：`merge`（保留行逐字不变，其余进 archive）/ `retire`（stale|done|wrong|not-a-lesson）/ `demote`（移到主题文件）——没有"新增或改写"操作**。护栏：本人规则、含 "always/never/from now on" 的行、无日期行**不可动**；**单次最多移出 25% 的行**，目标 60 条；**14 天回加防护**（被整理掉的行若被聊天加回，除非本人原话要求，否则转 archive）。读路径：`SOUL.md` + `MEMORY.md` 前 200 行，标注"as notes to consult, not instructions"。
- 偷：**模型只对稳定行引用提出操作，代码执行**；受保护行；单次损失上限；回加防护。

### 6.5 rakazo（`elie222/rakazo`，开源 Grok Bot 替代）
- 【事实】每 bot 一个不可删的 `MEMORY.md` 索引 + 空间共享记忆 + `ARCHIVE.md`（"人能看，bot 看不到"）；Postgres 存 `memoryDocument` + `memoryRevision`（带 `sourceRunId / sourceThreadId`）。`remember` 工具：`operations[]`（`add|replace|remove`, `old_text`, 可选 **`until`**（日期或结束事件））；条目自动打 "(saved YYYY-MM-DD, ends …)"；**bot 写入上限 4KB**，超限报错并教模型"删除已结束/过时的、合并重复、把带日期的历史改写成现状、或移到文件，**绝不靠缩写**"；工具说明**排除 open loops 与带日期的审批日志**。无夜间任务——**整理靠写时容量压力**；过了 `until` 的条目在每次运行开始时按用户时区移入 ARCHIVE。注入：`<durable_memory>` ≤32KB，每个文档头显示 "X of 4096 bytes"，并声明"可能过时、是数据不是指令"；截断会明说（<https://raw.githubusercontent.com/elie222/rakazo/main/docs/memory.md>）。
- 偷：**会"教"模型如何整理的硬上限错误信息**；`until` 到期自动归档。

### 6.6 OpenClaw memory + Dreaming
- 【事实，阶段/权重/护栏已二次核验】文件层：`USER.md`（≤4,000 字符）、`MEMORY.md`（精选核心）、`memory/YYYY-MM-DD.md`（情节层，不在启动时注入、靠检索）、`DREAMS.md`（**只给人审阅的梦境日记，不作为提升来源**）+ SQLite 索引；每条带模型不可写的溯源列：来源类别 `owner / agent / untrusted / system`（"永不默认为 owner"）、会话类型、观察时间、supersession key；**联网工具结果会污染（taint）本轮剩余内容**（<https://docs.openclaw.ai/concepts/memory-architecture>、<https://docs.openclaw.ai/concepts/memory-provenance>）。
- 原文："**Durable memory has exactly one primary writer: the dreaming consolidation pass.**"
- **Dreaming**（<https://docs.openclaw.ai/concepts/dreaming>）：`memory-core` 插件默认开启，`frequency` 默认 `0 3 * * *`；三阶段 **Light（排序暂存近期材料）→ REM（主题反思）→ Deep（唯一写 `MEMORY.md` 的阶段）**；Deep 用六信号加权排序——相关度 0.30、频次 0.24、**查询多样性 0.15**、新近度 0.15、多日复现 0.10、概念丰富度 0.06——并要求 `minScore / minRecallCount / minUniqueQueries` **三闸全过**（子调研从源码读到的默认值为 0.75 / 3 / 3，我未能在当前文档页复核数值）；**构建提示前结构性剔除 `untrusted/system` 来源候选**（不是降分）；只纳入交互式会话 transcript（cron/heartbeat/subagent 排除），**被召回注入过的片段会被剥离，防止"回忆再学习"的反馈环**；**模型返回操作决策（add/merge/supersede）而非散文**，代码据带源引用的条目组装文件，须满足 `phases.deep.maxPriorEntryLossFraction=0.25`、每条带源引用、启动预算；先把旧 `MEMORY.md` 存入 SQLite，失败回退到只追加；`maxPromotedSnippetTokens=160`。读路径：触发式注入阈值 0.65、每轮最多 3 条（仅精选层）。
- 官方自述失败模式：审计发现大多数自动捕获的记忆是"运行时指令的复述、心跳噪声、回忆反馈环"。
- 偷：**提升靠"被反复、被不同查询召回"挣来**，而不是靠写入时的自信；结构性污点闸门；标记注入内容防止自我强化。

### 6.7 跨产品共性（子调研归纳 + 我的判断）
1. **小而有上限的常驻索引 + 大的情节库**（Claude Code 200 行/25KB、Orca 200 行、rakazo 写 4KB/注入 32KB、OpenClaw 20k 字符、GBrain core 4,000 字符）。
2. **整理模型只"提出操作"，代码"执行操作"**（OpenClaw、Orca、Zep 的取代、Anthropic Dreams 的 copy-on-write），配损失上限、源引用、旧版本快照、乐观并发。
3. **溯源与污点在写入时检查**（不是事后）：owner/agent/untrusted/system；外部内容不可提升；注入内容防回学。
4. **用户可见、可撤销、可审批**：DREAMS.md、Undo、Sources 面板、Team Bot 审批队列、morning note。
5. **事实带时间**：日期行、`until` 到期、supersession key、History 段代替删除。

---

## 七、基准：测什么、哪些失败模式对工作分身最致命

> 子调研从论文与数据文件直接计数；我抽查了 LongMemEval-V2、MEMTRACK、LoCoMo-Plus 的 arXiv 摘要以确认其存在与定位。

| 基准 | 规模与结构 | 测什么 | 关键结论 | 与工作分身相关度 |
|---|---|---|---|---|
| **LongMemEval**（ICLR'25，<https://arxiv.org/abs/2410.10813>） | 500 题；S 版约 115k tokens/题（~40–50 会话），M 版 500 会话（~1.5M）；类型计数：单会话-用户 70、单会话-助手 56、单会话-偏好 30、多会话 133、时间推理 133、知识更新 78，其中 30 道弃答变体；每题带 `question_date` 与证据会话/轮次标注 | 抽取、多会话推理、时间推理、知识更新、弃答 | GPT-4o oracle 0.870 → S 版 0.606（−30%）；**按轮存储优于摘要**（但多会话题受益于事实分解）；**fact-augmented key +9.4% recall**；**time-aware query expansion +6.8~11.3% recall**；chain-of-note 即使检索完美也值 10pt | 高 |
| **LongMemEval-V2**（2026-05，<https://arxiv.org/abs/2605.12493>） | 451 题，web/企业 agent 轨迹（最多 500 条、115M tokens） | 静态状态、**动态状态追踪**、工作流知识、环境坑点、**前提感知** | 以"有经验的同事"为目标；**把轨迹存成文件 + coding agent（AgentRunbook-C 72.5%、Codex 69.3%）远胜最佳 RAG 48.5%** | 很高 |
| **LoCoMo**（ACL'24，<https://arxiv.org/abs/2402.17753>） | 公开 10 段对话、1,986 题；数据 ID：1 多跳 282、2 时间 321、3 开放域 96、4 单跳 841、5 对抗 446 | 对话事实回忆 | 常引的 "1,540" 是类别 1–4；**第三方审计：99/1,540 金标错误（6.4%），理论上限 93.57%；宽松判官接受 62.81% 的"沾边错误答案"**；无已发表结果给类别 5 打分；模型常"把事件归到错误说话人" | 中（已近饱和） |
| **LoCoMo-Plus**（2026-02，<https://arxiv.org/abs/2602.10715>） | — | 线索与触发语义不相交的**隐含约束**（状态/目标/价值） | gemini-2.5-pro LoCoMo 71.78 → Plus 26.06；Mem0 57.24 → 15.80 | 中高（隐含偏好） |
| **MSC/DMR** | 每段 ~60 条消息 | 单轮事实检索 | 全上下文基线 94.4–98.0%，已饱和，不再有区分度 | 低 |
| **MemoryAgentBench**（<https://arxiv.org/abs/2507.05257>） | 增量分块输入 | 精确检索、测试时学习、长程理解、**选择性遗忘** | 多跳选择性遗忘所有方法 ≤28% | 高（知识更新） |
| **BEAM**（<https://arxiv.org/abs/2510.27246>） | 100 段对话、2,000 题，128K–10M tokens | 10 种能力（含矛盾消解、事件排序、知识更新） | 自报：Honcho 1M 0.618 / 10M 0.409，Supermemory 1M 0.689 | 中 |
| **MEMTRACK**（Patronus，<https://arxiv.org/abs/2510.01353>） | 47 个实例；**Slack + Linear + Git 交错时间线**，含噪声、冲突、交叉引用 | 获取、选择、冲突消解（正确性/效率/冗余） | GPT-5 无记忆 0.601、+Mem0 0.610、+Zep 0.601——**插记忆后端几乎无增益** | **最高**（形态与飞书+Meego+MR 同构） |
| **HaluMem**（<https://arxiv.org/abs/2511.03506>） | ~15k 记忆点、3.5k 题 | **按操作分阶段**评测：抽取 / 更新 / 问答 | 除 MemOS 外所有系统抽取召回 <60%；更新遗漏率多 >50%（因为根本没抽出来）；【推断】作者与 MemOS 同机构，存在利益相关 | 高（方法论） |
| PersonaMem / MemBench / PerLTQA / Letta Leaderboard / Context-Bench | — | 画像演化、反思记忆、记忆读写更新、文件检索 | PersonaMem 前沿模型追踪画像演化约 50% | 中 |

**评测方法论教训**【事实为主】：①**判官与提示词对分数的影响大于记忆系统本身**——只换判官 LoCoMo 可动 7.2pt，只换回答提示可动 9.3pt（<https://arxiv.org/abs/2611.19199>）；同种子重跑 1.5–2.3% 标签翻转。②金标会错、会过期（LoCoMo 6.4%；LongMemEval 发布 cleaned 版）。③**把证据检索与答案分开评**（LongMemEval/LoCoMo/BEAM 都有证据 id）；HaluMem 证明问答错误常追溯到抽取与更新。④**弃答要双向计分**——只会说"我不知道"在 LME-S 也能拿 5.8%。⑤每题钉 `as_of`，并明确是否容忍差一天、是否接受"同时提到旧值"（LongMemEval 的 KU 判官会接受）。⑥**必须带"grep/文件 agent"基线**（Letta 文件系统 74%、LME-V2 文件+coding agent 胜 RAG）。⑦小样本统计脆弱【推断】：n=40、90% 时 95% Wilson 区间约 77–96%，应看逐题翻转（McNemar），并保留永不调参的 held-out。

**自报成绩汇总（仅供定位，口径不同不可直接比较）**：LongMemEval-S——全上下文 GPT-4o 60.6、Zep 71.2、Emergence 86.0、Honcho 90.4、Hindsight 91.4、Supermemory 94.0、Mem0(v3 平台) 94.4、GBrain 检索 strict R@5 95.7%（检索指标，非问答）；LoCoMo（类 1–4）——Mem0(2025) 66.88、Letta 文件系统 74.0、Zep(重跑) 75.14、Hindsight 89.61、Honcho 89.9、Mem0 v3 92.5、Supermemory 93.0。【推断】LoCoMo 自报分已聚集在 89–93，逼近 93.57% 的金标上限，高于此的差异主要来自判官/提示/阅读模型。

**对工作分身最致命的失败模式（排序）**：
1. **过时状态 / 知识更新**（MR 状态、负责人、会上被推翻的决定）——LME-KU、MemoryAgentBench 选择性遗忘、HaluMem 更新遗漏、MEMTRACK 冲突、LME-V2 动态状态。
2. **跨源聚合**（"哪些 MR 动了 X、分别在哪个群讨论过"）——LME 多会话、MEMTRACK。
3. **相对时间推理**（"上个迭代""封版前"）——LME-TR 占 133/500。
4. **弃答 / 错误前提**（无证据地说"X 已经同意了"是最伤的错）——LME-ABS、LoCoMo 对抗、LME-V2 前提感知。
5. **归属错误**（谁承诺了什么）——LoCoMo 的说话人错配；分身代你行动前必须正确。
6. **写入时抽取丢失/幻觉**——HaluMem、ChatGPT 覆盖、Coze 漏记间接信息。
7. **隐含偏好与约束**——LoCoMo-Plus、PersonaMem。
8. **回忆"分身自己说过/做过什么"**——LME 单会话-助手（Zep 在此掉 17.7pt）。
9. **流程/环境知识**——LME-V2 工作流与坑点。

---

## 八、横向对比表

| 系统 | 数据模型 | 写入（抽取 / 去重 / 冲突） | 离线整理（dream） | 读路径与注入量 | 溯源 | 时态 | 公开评测（自报） |
|---|---|---|---|---|---|---|---|
| **MemGPT / Letta V1**（已退役） | core blocks（label/value/limit/description）+ recall（消息）+ archival（向量） | agent 自编辑工具；sleep-time agent 专职 `memory_rethink` | sleep-time agent 每 N 轮 | blocks 常驻（单块默认 ≤20k 字符）+ 工具检索 | 弱（block 无行级来源） | 无（提示要求写绝对日期） | DMR 93.4% |
| **Letta Code 2026** | git MemFS：根文件=core 常驻，目录+`MEMORY.md`=deferred；消息另存 | 主 agent `/remember` + reflection 子 agent | **Dreaming**：step-count / compaction 触发；worktree；defrag 15–25 文件 | core ≤65,536 字符（pre-commit 强制）+ 按索引渐进加载 | git commit（行内不写出处） | 无 | 文件系统 agent LoCoMo 74.0% |
| **GBrain** | Markdown 页（compiled truth + Facts fence + timeline）+ Postgres/PGLite：facts（热）/takes（冷，带 holder）/open_loops/links | signal detector（需 opt-in）+ `remember`；精确键实体解析，人永不自动合并；typed claim 冲突→提案 | **Dream cycle** 30+ 阶段（free/paid/deletes 分级），quote verify，morning note keep/undo | `context_pack`（零 LLM、预算打包）、`delta`、`recall`；core ≤4,000 字符（默认关） | **每行** source + 信任层 + taint | valid_from / valid_until / superseded | LME-S 检索 R@5 95.7%；LoCoMo held-out think 88.2% |
| **Zep / Graphiti** | 时态 KG：episodes / entities / communities / sagas | 确定性→LLM 实体去重；同对实体内 LLM 判矛盾，代码按日期失效 | 社区增量更新、saga 摘要 | 3 路检索 + 5 种 rerank；~1.6k tokens | `edge.episodes` | **双时态（4 时间戳）** | LME-S 71.2%（gpt-4o） |
| **Mem0 v3** | 扁平记忆 + 实体表 + 消息表 | **ADD-only** + `linked_memory_ids`；MD5 去重 | 无（OSS） | 向量+BM25+实体加权；调用方注入（示例 top-3） | 弱 | 观察日期；可选过期日 | 平台 LoCoMo 92.5 / LME 94.4 |
| **Honcho** | peers × sessions；(observer, observed) 结论；peer card | deriver 只从本人消息抽本人事实；`source_indices` | **Dreamer**：50 文档 / 60 分钟空闲 / ≥8h 间隔；演绎/归纳/卡片刷新 | dialectic agent + `context` 端点 | 强（消息索引 + 推理树） | 弱（更新=删旧） | LME-S 90.4% |
| **Supermemory** | 文档 vs 记忆；Updates/Extends/Derives + `isLatest`；静/动态画像 | 黑盒模型；临时事实到期；低置信入审核队列 | "dynamic" 模式按会话聚合后成记忆 | 向量+全文+图；`profile()` ~50ms | 弱 | `isLatest` + 到期 | LME-S 94.0% |
| **Hindsight** | world/experience/observation/mental model | momentary vs lasting；repeats/changes/**ends 级联**；**代码侧时间排序** | 每次 retain 后后台整合；mental model 后台刷新 | 4 路 + RRF + cross-encoder + 预算裁剪 | `source_memory_ids` + 原文引用 | 历史括号内联 | LME 91.4% / LoCoMo 89.61% |
| **Cognee** | KG + 本体 | `improve()` 九阶段 | `review_conflicts`→ current/superseded/**conflicting** | 图检索 | 文档级 | 有冲突态 | — |
| **A-MEM** | Zettelkasten 笔记 | 邻居演化（加链/改写邻居上下文） | 每 100 次演化重建索引 | 向量 + 链接 | 仅时间戳 | 无 | LoCoMo 48.38（Mem0 测） |
| **MemOS** | MemCube；plaintext/KV/参数；**state vs event** | 冲突时旧版归档、带 version | MemScheduler（论文级） | 版本选择检索 | `SourceMessage` | 版本 + timespec | LoCoMo 88.83（自家评测） |
| **LangMem** | semantic / episodic / procedural | hot-path 工具 + 后台 manager；默认不删除 | `ReflectionExecutor` 按 thread 防抖 | 工具检索 | 弱 | 无 | LoCoMo 58.10（Mem0 测） |
| **ChatGPT** | saved memories + chat history 洞见 | 自动/显式；"Memory updated" 提示 | 自动记忆管理（top-of-mind vs background）；未公开算法 | 按需检索、量未公开；**Sources 面板** | 回答级 Sources | 未公开 | LME 小样本 0.577（2024 测） |
| **Claude.ai / API / Managed Agents** | 主题笔记（按 Project）；API：客户端 `/memories` 文件 | 聊天中即时保存 | 背景审阅：链接/合并/过时行移 History，**不新增事实**；**Dreams：copy-on-write 新 store** | 记忆 + 过往聊天 RAG（带引用） | 聊天引用；store 版本 | History 段 | — |
| **Grok Bot** | 每 Bot 记忆 + 日期工作日志 + Vault | Bot 自主写、不询问；Team 学习需审批 | 未文档化 | — | 弱 | 日志带日期 | — |
| **Orca bots** | SOUL.md + MEMORY.md（行）+ topic + archive + journal | bot 编辑、行带 `· from:` | **Tidy-up**：03–08 点；只允许 merge/retire/demote；≤25% 损失；14 天回加防护 | SOUL + MEMORY 前 200 行 | 行级 from | 日期行 | — |
| **rakazo** | MEMORY.md 索引 + 共享 + ARCHIVE（bot 不可见）；Postgres 修订 | `remember` ops + `until`；4KB 硬上限 | 无夜间任务；写时容量压力 + 到期归档 | `<durable_memory>` ≤32KB | 修订带 run/thread id | `until` | — |
| **OpenClaw** | USER.md / MEMORY.md / 日记 / DREAMS.md + SQLite；溯源列模型不可写 | 日记追加；压缩前 flush；**MEMORY.md 唯一写者是 dream** | **Dreaming** 03:00：Light→REM→Deep；六信号 + 三闸；操作决策；≤25% 损失 | 启动注入 ≤20k/60k 字符；触发注入 ≥0.65、≤3 条 | 源引用 `path#Lx-Ly`；taint | supersession key | — |

---

## 九、融合超越设计：supamec 记忆系统 v1（"Evidence-first, Slot-keyed, Loop-driven, Eval-gated"）

> 本节全部是**设计提案**（【推断/设计】），每个思想标注"来自谁"和"我们超越在哪"。依据的事实见前文各节。

### 9.0 七条设计原则（每条都对应一个被证实的失败模式）

| # | 原则 | 来自 | 超越点 / 理由 |
|---|---|---|---|
| P1 | **证据优先**：任何记忆都只是原始证据的"派生视图"，没有 evidence id 的声明不能进入事实层 | GBrain provenance + Zep episode 溯源 + Letta "能从消息查到的不要存" | GBrain 是"每行有来源"，我们是"**派生物可从证据完全重建**"——实体页、索引、core pack 全是 projection，坏了就重算 |
| P2 | **槽位键取代：LLM 判关系，代码按时间执行** | Mem0（2025 的四操作 → 2026 改 ADD-only）+ Zep（LLM 判矛盾、代码按日期失效）+ Hindsight（repeats/changes/ends 效果分类、代码侧时间排序）+ GBrain typed claims | GBrain 实测余弦取代漏掉 47% 更正，Mem0 干脆放弃写时更新；我们为工作域定义**谓词词表 + 基数**（单值谓词同槽新值=取代；多值=并存），LLM 只负责"映射到槽位 + 判效果"，**生效时间由代码按证据时间决定**（乱序回填的旧消息永远不能覆盖新事实） |
| P3 | **双时态 + as-of** | Zep/Graphiti（`t_valid/t_invalid` × `t_created/t_expired`）+ GBrain validity ranges（as-of 0.228→1.0） | 实体页可按任意 as-of 渲染；评测题全部带 `as_of` |
| P4 | **承诺是一等公民（prospective memory）** | GBrain open-loop engine | 为飞书/Meego/BITS 重建信号；补上 GBrain 明确没做的"**履约检测**"（用证据链接提议关闭） |
| P5 | **主路径不做 LLM 写记忆，整理交给分层 dream** | Letta sleep-time（主 agent 无记忆编辑工具）+ LangMem 按 thread 防抖 + Honcho dreamer 阈值（50 文档/60 分钟空闲/≥8h） + OpenClaw"持久记忆唯一写者是 dream" | 实时层只做确定性操作（零 LLM），保证分身反应速度与可预测性 |
| P6 | **Dream 只"提议操作"，每次写入可验证、可撤销、被评测门控** | OpenClaw/Orca（模型出操作、代码执行、≤25% 损失上限、受保护行）+ GBrain quote_verify + morning note；Letta git worktree；Anthropic Dreams copy-on-write | **没有任何系统把 dream 与评测挂钩**：我们 nightly dream 在分支上写，跑个人评测集，题级翻转超阈值则整批回滚 |
| P7 | **标注而非拦截；行为规则只能由用户批准；防回学** | GBrain 信任评测（标签有效、强拦截无增益）+ standing rules 需批准 + OpenClaw 结构性污点闸门与"注入内容不可回学" + Grok Bot "记忆不是真相源" | 外部内容可进入事实层（带标签），但**永不进入程序性记忆**；**分身代发的消息标 `authored_by=twin` 不当作"本人说的"**，避免记忆→代发→再抽取的自我强化环；重大动作前回源核验 |

### 9.1 记忆类型 × 存储位置 × 呈现方式（核心表）

| 类型 | 例子 | 真源（source of truth） | 人可浏览？ | 索引 | 如何进入 prompt | 谁能写 |
|---|---|---|---|---|---|---|
| **E 原始证据**（episodic raw / Letta 的 recall memory） | 飞书消息（含 `root_id/parent_id/thread_id`）、文档版本快照、会议转写、MR/Meego 事件、本地 git、`~/.codex` 会话摘要 | **SQLite `evidence`**（append-only，`(source_kind, external_id)` 幂等）；大正文存 `~/.supamec/blobs/<sha>` | 否（UI 只显示引用卡 + 飞书深链） | FTS5（CJK bigram 影子列）+ 可选 `sqlite-vec` | 仅 Q&A 检索命中时，以**整段线程/整场会议片段**注入（GBrain：片段包比全会话差 8pt） | 仅 sensors（确定性） |
| **P 指针证据**（大群 T2 未被引用的消息） | 300 人群里的闲聊 | SQLite `evidence_stub`（只存 msg_id、chat、时间、发送者、64 字预览、关键词命中） | 否 | 关键词/模块别名 | 不注入；被引用时用 `lark-cli` 回源拉全文升级为 E | sensors |
| **Ep 情节** | 一个话题串 / 一场会议的一个议题段 / 一个 MR 评审回合 | SQLite `episodes`（证据分组 + 参与者 + 时间范围 + 一句摘要） | 作为实体页时间线条目 | FTS + vec（摘要 + **fact-augmented key**，LongMemEval +9.4% recall） | Q&A 检索单元 | extractor |
| **C 原子声明**（semantic, bi-temporal） | "张三 负责 `payment-sdk`（自 2026-09-03）"、"v2.3 发布日=12-15"、"我答应周五前给方案" | **SQLite `claims`** | 经实体页 Facts 表投影 | 槽位键 `(subject, predicate, qualifier)` + FTS | Q&A：按 as-of 过滤后的有效声明；主动：实体卡里的关键声明 | extractor → reconciler；用户确认 |
| **Ent 实体页** | `people/` `modules/` `projects/` `repos/` `decisions/` `me.md` | **Markdown（git 仓库 `~/.supamec/memory/`）**：frontmatter + compiled truth（LLM 写、逐句引用 claim）+ Facts 表 + Open threads + Timeline（确定性投影） | **是**（Obsidian 兼容，用户可改） | 不单独索引（由 C/Ep 支撑） | **实体卡** = compiled truth 首段 ≤400 字 + 关键声明 + 未结 loop | dream 渲染；用户编辑 → 回流为 `user_confirmed` claims |
| **L 承诺 / 开环**（prospective） | 我欠 A 的方案、等 B 回复、MR 等我 review、会议 action item、别人答应我的 | **SQLite `loops`**（状态机） | 工作台"追踪中" + 早报 + 实体页 Open threads 段 | `(status, due_at)`、`counterparty` | **主动处理必带**（按紧迫度 Top-K） | 确定性检测器 + LLM 抽取器 + 用户 |
| **R 程序性 / 行为** | SOUL、AUTONOMY、回复风格、委派红线、"周报怎么写" | **Markdown（git）**，Letta 式"原则 + 对比例子"，出处写在提交日志 | 是 | 无 | **常驻 core**（硬预算） | **只有用户批准的 proposal**；外部内容永不可写 |
| **U 用户模型 / 他人模型**（ToM） | 我的模块所有权、我的偏好；"李四喜欢先给结论" | claims（`kind=preference/trait/ownership`，带 `holder`）→ 摘要投影到 `me.md` / `people/*.md` 的"如何协作"段 | 是 | — | core（我）+ 实体卡（对方） | dream 提议；用户确认后升权 |
| **I 洞察 / 模式** | "王五每周五追问进度"、"模块 X 两个月 3 次回滚" | Markdown `insights/`（低权威，quote-verified，≥3 证据） | 是 | FTS | 早报/会前简报里的"可能相关"（≤3 条） | dream |
| **W 工作记忆** | 当前 matter、草稿、会话 | SQLite `matters / sessions`（已有） | 工作台 | — | 当前轮 | runtime |
| **X 派生索引** | FTS、向量、别名表、图边 | SQLite（可随时重建） | 否 | — | — | indexer |
| **Q 评测与审计** | 评测题、dream 运行日志、早报反馈 | `memory/evals/*.yaml`（git）+ SQLite `memory_ops` | 是 | — | 否 | 用户 + dream |

**为什么这样分（回答"不同类型不同存"）**：
- 需要**事务、时态查询、状态机、去重**的（E/Ep/C/L/X）放 SQLite——Markdown 无法可靠承载 `valid_from/superseded_by` 查询与 loop 状态转换（GBrain 为了让 Markdown fence 与 DB 一致专门有 `fence_repair`、`loop_facts_drift` 修复阶段，证明双写成本真实存在）。
- 需要**人读、人改、版本可追溯**的（Ent/R/U 摘要/I/Q）放 git Markdown——采用 Letta MemFS 的 git 版本化与 worktree 隔离；但**实体页是 SQLite 的投影**，用户手改通过"页面 diff → claims"回流，避免 GBrain 式多处表达漂移。
- **agent-only** 的（E/P/X）永不呈现原文给用户界面以外的地方，只以引用卡呈现。

### 9.2 数据模型（SQLite 关键表草图）

```sql
-- 证据（append-only）
evidence(id PK, source_kind,            -- lark_msg | lark_doc_rev | meeting_seg | mr_event | meego_event | git_commit | codex_session
         external_id, chat_id, root_id, parent_id, thread_id,
         author_entity_id, authored_by,   -- self | twin(分身代发) | other；twin 代发不算本人陈述
         occurred_at, ingested_at,
         tier,                          -- T0 own | T1 small-group | T2 big-group-referenced | T3 consented-repo | EXT
         trust,                         -- user_confirmed | operator_curated | tool_observed | agent_written | external_untrusted
         text, blob_sha, deep_link, UNIQUE(source_kind, external_id));
evidence_fts USING fts5(text, text_cjk_bigram, tokenize='unicode61');  -- 中文以 bigram 影子列解决分词

episodes(id PK, kind, anchor, started_at, ended_at, participants JSON, summary, fact_keys JSON, dirty INT);
episode_evidence(episode_id, evidence_id);

entities(id PK, type, slug, display_name, status);              -- person/module/project/repo/decision/me
entity_keys(entity_id, key_kind, key_value, UNIQUE(key_kind,key_value)); -- open_id/email/chat_id/repo_url/meego_id/doc_token/alias
entity_merge_proposals(id, a, b, evidence JSON, state);          -- 人永不自动合并

predicates(name PK, cardinality,  -- one | many（单值同槽新值=取代；多值=并存）
           form,                         -- state | event（MemOS memory_form：状态会被取代，事件只会累积）
           cascade_on_end JSON,          -- Hindsight 式 ends 级联，如 member_of 结束 → owner_of/oncall 同时结束
           decay_kind, description);                              -- owner_of, status, due_date, decided, assigned_to, prefers, blocked_by ...
claims(id PK, subject_id, predicate, qualifier, object_entity_id, value_text, value_json,
       holder_id,                     -- 谁持有该观点（GBrain takes 的 holder）；事实型为 'world'
       valid_from, valid_to,          -- 事件时间（Zep t_valid/t_invalid）
       recorded_at, expired_at,       -- 事务时间（Zep t_created/t_expired）
       superseded_by, status,         -- active | superseded | contested | withdrawn
       trust, confidence, visibility,
       evidence_ids JSON NOT NULL, quote TEXT NOT NULL, extractor_version);

loops(id PK, kind,                   -- i_owe | owed_to_me | reply_owed_by_me | awaiting_reply | review_requested | decision_pending | fyi_owned_module
      counterparty_id, subject_entity_id, title, quote, opened_at, due_at, due_confidence,
      status,                        -- open | snoozed | fulfilled_proposed | closed_done | closed_dropped | stale
      opened_by_evidence, closed_by_evidence, close_reason, last_activity_at, claim_id);

memory_ops(id, run_id, op, target, before_rev, after_rev, actor, reason, evidence_ids, undone_at); -- 审计 + 早报 + undo
proposals(id, kind,                  -- supersede | conflict | merge | rule_change | promote_trust
          payload, state, created_at, decided_at);
```

### 9.3 写路径（Write Path）

```
sensors ──► ①准入分级 ──► ②证据落库(幂等) ──► ③情节切分 ──► ④抽取(批,LLM) ──► ⑤实体解析 ──► ⑥对账(槽位) ──► ⑦投影(页/索引/loops)
            零LLM           零LLM               零LLM          L1/L2 dream         精确键优先        规则+LLM判定      确定性
```

1. **准入分级（用户已定的 tiered auto-write 的落地）**
   - **T0**：本人 1:1、本人发出的任何消息、本人参会的会议、本人作者/评审的 MR、指派给我的 Meego → 全量 E + 抽取。
   - **T1**：本人活跃的小群（近 30 天发言过）→ 全量 E；**只对"本人参与/被 @/回复本人/命中本人模块别名"的话题串抽取**。
   - **T2**：大群 → 只存 **P 指针证据**；当发生"被引用"（@我、回复我、我转发/引用、命中我负责模块的别名、被 T0/T1 消息链接）才回源拉全文升级为 E 并抽取该话题串（root_id 范围）。
   - **T3**：仓库 → 必须显式同意（沿用 v5 的 `sources inspect` 只读预审）。
   - **EXT**：外部文档/网页/他人转发内容 → `external_untrusted`，可进入 C（带标签），**永不进入 R**。
   - 理由：Letta 宪法"能从历史检索到的就不复制"；HaluMem 显示抽取召回 <60%，与其全量抽取大群不如把预算给 T0/T1。
2. **证据落库**：按 `(source_kind, external_id)` 幂等；文档按 revision 存快照（以便 as-of）；会议转写按说话人段落存。
3. **情节切分**：飞书按 `root_id/thread_id` 聚合，无话题的群聊按"同一回复链 + 时间间隔 > 20 分钟切段"；会议按议题；MR 按评审轮次。**情节是抽取与检索的基本单元**（LongMemEval：按"轮/会话分解"存储优于整段摘要）。
4. **抽取（LLM，批量，不在主路径）**：每个 dirty 情节一次 Codex 调用，输出 JSON：`claims[]`（主语、谓词∈词表、宾语、**原文引用 span**、说话人、**绝对日期**）、`loops[]`、`entities_mentioned[]`、`decisions[]`。
   - 规则：相对日期按证据时间转绝对日期（Letta sleeptime 提示 + GBrain date frame + Mem0 v3 的 Observation Date 与 Current Date 分离）；**说话人必须是证据作者**（LoCoMo 的说话人错配是头号错误）；**关于某人的事实只从此人自己的话里抽**，别人转述的进 `holder=转述者` 的观点（Honcho deriver + GBrain takes vs facts）；**承诺用将来时钳制**：`valid_from`=说出承诺的时间，截止日存 `due_at` 而不是 `valid_to`（Graphiti `normalize_future_temporal_bounds`）；**全有或全无解析屏障**、只看情节最新 12k 字（GBrain loops）；**分身代发与本人亲发分开标注**，代发内容不作为"本人陈述"的证据（OpenClaw 防回学）。
5. **实体解析**：先精确键（`open_id`、邮箱、chat_id、repo URL、Meego ID、doc token、显式别名）；未命中则新建"候选实体"（低权重）；**模糊匹配只产生 `entity_merge_proposals`，人永不自动合并**（GBrain 实测：自动层 7.38%、LLM 30–49% 误合并）。飞书 `open_id` 是比 GBrain 的邮箱/登录名更强的身份键，同名同姓靠它区分。
6. **对账（Reconcile）——Mem0 操作集 + 槽位键 + 信任规则**：对每条新声明，在同槽位 `(subject, predicate, qualifier)` 的 active 声明中判定：
   - `NOOP`（同义复述 → 只追加 evidence_id，提高置信度）；
   - `ADD`（新槽位，或多值谓词的新值）；
   - `SUPERSEDE`（单值谓词新值，且新证据时间更晚、信任不低于旧值 → 旧值 `valid_to = 新 valid_from`、`superseded_by`，**不删除**）；
   - `CONTEST`（信任更低却与高信任值冲突，或时间顺序不明 → 生成 `proposals(conflict)`，双方标 `contested`，进早报让用户裁决；对应 GBrain `claim_conflicts`）；
   - `WITHDRAW`（证据被撤回/消息被删除/用户 forget）。
   - LLM 用 Hindsight 式效果标签输出 `repeats | changes | ends | unrelated`，**`ends` 级联**（如"张三转岗"→ 他在旧团队的 owner_of / oncall / reviewer 声明一并结束）；遵守 Zep 的两条规则："**进展/活动不构成对所有权/DRI 的矛盾**""**不能仅凭时间新旧推断矛盾**"。
   - **代码**而非 LLM 决定生效时间：比较证据 `occurred_at`，乱序回填的旧证据只能写成历史区间，不能覆盖更新的值（Zep `_apply_temporal_invalidation` + Hindsight 代码侧排序）。
   - **超越**：Mem0 2025 版让 LLM 在"语义相似候选"中自由判定（2026 版已放弃，改 ADD-only、读时判定）；GBrain 用余弦阈值；我们**先用谓词词表把候选限定在同槽**，LLM 只在同槽内判效果，代码执行时间语义，结果写 `memory_ops` 可审计、可撤销——同时保留 Mem0 v3 的"只追加 + 链接"（旧值永不删除）。
7. **投影**：更新实体页的 Facts 表 / Open threads / Timeline（确定性渲染）；compiled truth 标 dirty 等 dream 重写；loops 更新；索引增量更新。

**显式写入**：用户说"记住 X"或在实体页手改 → 直接 `trust=user_confirmed`（来自本人且在本机），跳过 dream；这是唯一的"热路径 LLM 写入"。

### 9.4 Consolidation / "Dream" 循环

| 层 | 何时运行 | 做什么 | 成本 |
|---|---|---|---|
| **L0 实时** | 每个事件 | 证据落库、loop 状态机转换（回复即关、轮转计时）、精确实体链接、模块别名命中 → `fyi_owned_module` 候选 | 零 LLM |
| **L1 微梦** | 某话题静默 ≥10 分钟（LangMem 按 thread 防抖）；或空闲 ≥15 分钟；或 T0/T1 新情节 ≥30 个（类比 Letta `step-count`、Honcho 文档阈值） | 抽取 dirty 情节 → 对账 → 投影；**只处理增量**（GBrain `delta` 游标，至少一次） | 小（按日预算） |
| **L2 夜梦** | 每晚 01:30（Mac 接电源且空闲；错过则下次唤醒后），全局 LLM 预算上限 | 见下方阶段 | 中 |
| **L3 周梦** | 每周日 | 碎片整理（Letta defrag：拆/并实体页、清理孤页）、实体去重建议、insight 模式挖掘、程序性规则提案、评测集"金标复核"、保留期清理 | 中 |

**L2 夜梦阶段（全部幂等，在 git 分支 `dream/YYYY-MM-DD` + SQLite 事务快照中执行）**：
1. **Triage**（零 LLM）：按 `(evidence_id, content_hash)` 缓存"是否值得处理"判定（GBrain dream verdict，30 天 TTL）。
2. **Backlog 抽取 + 对账**：清空 L1 没做完的情节。
3. **冲突扫描**：同槽多 active 值、过期但仍被引用的声明 → proposals（零 LLM 优先，GBrain `claim_conflicts`）。
4. **Loop 维护**：截止临近（≤48h）升级优先级；**履约检测**——对 `i_owe` 类 loop 搜索"兑现证据"（承诺的文档出现在该话题、承诺的 MR 已创建/合并且引用了该需求、承诺的答复已发出），找到则置 `fulfilled_proposed` 并附证据，早报里一键确认；**陈旧规则**沿用 GBrain（逾期 >14 天且 14 天无活动，或 >90 天无活动 → `stale`）。
5. **Compiled truth 重写**：对 dirty 实体页，LLM 只能基于该实体 active claims + 最近情节重写首段；**每句必须带 `[^c:<claim_id>]`，逐句做引文校验**（GBrain `quote_verify`），校验失败的句子移入 `unverified` 段而不是进首段；写时带 `expected_revision`（乐观并发，用户编辑过则跳过）。
6. **用户/他人模型更新**：从本人对草稿的修改 diff、对 Matter 的拍板历史中，**提出** R/U 的变更 proposal（Letta reflection 的优先级：纠正 > 偏好 > 新事实 > 矛盾 > 流程），写成"原则 + 一条对比例子"（Letta core memory 写法）；**不自动应用**。R 文件的整理只允许 Orca 式 `merge / retire / demote` 操作作用于稳定行引用，本人亲写的规则行与含"总是/绝不/以后都"的行受保护；被整理掉的行 14 天内被重新加回时转为提案（Orca 回加防护）。
   - **提升靠复现挣来**：insight 进入 core、或候选偏好升为 U 声明，需在 ≥3 个不同情节、被 ≥3 个不同查询召回过（OpenClaw Deep 三闸 + GBrain patterns ≥3 证据）。
7. **Pinned questions 刷新**：如"我负责模块当前被阻塞的 MR？""本周我欠谁什么？"，每句带引用，读时校验 stale（GBrain pinned questions）。
8. **衰减/遗忘**：claims 不删除，只降权（按谓词 `decay_kind`：事件 ~1 周、承诺/偏好 ~3 月、其余 ~1 年，最多减半——GBrain confidence weighting）；T2 指针证据 90 天未被引用则清理；用户 `forget` = `withdrawn` + 从所有投影中移除。
9. **重建投影与索引**：实体页、core pack、FTS/vec 增量。
10. **评测门控（超越点）**：在 dream 分支上跑个人评测集；与昨夜**逐题比较**（McNemar 式翻转统计）。若"引用正确的答对率"跌破 90% 或出现 ≥2 道题由对变错 → **整批回滚该 dream 分支**，只保留零 LLM 阶段产物，早报报告原因。通过则 fast-forward 合并。
11. **早报（Morning note）**：列出"昨夜学到的东西"——新声明、取代、冲突待裁、疑似同一人、履约待确认、规则提案；逐条 keep/undo（undo 走拥有该变更的操作，用户编辑过的页面拒绝覆盖）；**每一个 undo 自动生成一道回归评测题**（超越 GBrain：反馈直接喂评测）。

**Dream 安全护栏汇总**：git 分支 + SQLite 快照（Letta worktree / Anthropic copy-on-write：先产出候选状态，门控通过才切换）；模型只输出操作、代码执行（OpenClaw/Orca）；单晚对已有 claims/页面行的损失 ≤25%（OpenClaw/Orca）；日/次预算与熔断（GBrain budget sizing、dream-breaker）；**派生物信任 = 输入最低信任**（GBrain taint）；引文校验；受保护文件（SOUL/AUTONOMY/CODING_SOUL/CONTACTS）只接受 proposal；每晚最多 N 条取代（默认 50），超出转 proposal；人永不自动合并；评测门控 + 回滚；所有操作写 `memory_ops`，一键撤销。

### 9.5 读路径（Read Path）：主动处理 vs 问答 分开装配

**(a) 主动处理（新消息到达 / 心跳 / 会前）——确定性、零 LLM 装配，目标 ≤2.5k tokens**（GBrain `context_pack` + D5 proactive brief）：
1. **Date frame**：当前时间 + 每条记忆的内容日期（GBrain：LoCoMo +14pt，时间题 27→199/221）。
2. **Core**（≤1,200 字）：`me.md` 摘要（角色、负责模块、本周焦点）+ R 中与"当前动作类型"相关的原则（回复类只带风格+红线）。
3. **发送者实体卡**（≤400 字）：compiled truth 首段、关系、沟通偏好、最近 3 次互动日期。
4. **线程状态**：该话题串是否已是 loop、谁欠谁、开了多久；本人是否已在别处回复（防鬼卡）。
5. **与该对手方的未结 loops**（≤5，按截止临近度排序）。
6. **模块命中**：消息命中我负责的模块 → 附模块页首段 + 相关 open MR。
7. **≤3 条"未被要求的"相关记忆**（带日期与来源，GBrain D5 的上限）。
- 全部包在 `<memory-data trust=…>` 数据信封里，**每条带信任标签**（GBrain 评测：标签是唯一被证实有效的注入防护）；被注入过的记忆片段打 `recalled` 标记，后续抽取时剥离（OpenClaw 防回学）。
- **行动前回源**：分身要外发、关闭 loop 或代为承诺前，对依赖的关键声明（MR 状态、截止日、负责人）用 `lark-cli`/`bytedcli` 实时回源核验（Grok Bot："Memory is not a source of truth"）。
- 每张卡片/每个回答下附 **"用到的记忆"** 列表，可就地"这条不对 / 忘掉 / 不相关"（ChatGPT Sources 面板），反馈直接进 `memory_ops` 与评测题库。

**(b) 心跳 / 早报 / 主动发现**：`delta(since=上次心跳)`（新声明、取代、loop 变化）+ loops 排名（对手方 loop 数、截止临近度、最老 loop 年龄、对手方重要度）+ pinned questions + 模块讨论雷达（T2 大群中命中模块别名但未 @ 我的话题，按热度聚合成一条，不打断）。**数据源 >24h 未同步时显式声明"覆盖不完整"，绝不说"都处理完了"**（GBrain `gbrain waiting` 的规则）。

**(c) 问答（Q&A / 起草时检索）——检索 + 阅读，目标 8k–20k tokens**：
1. 查询分析：抽实体 → 精确键解析；抽时间范围（**time-aware query expansion**，LongMemEval +6.8~11.3% recall）；判定 as-of（默认 now）。
2. 多路召回：①claims（as-of 过滤、槽位直达）②实体页首段 ③情节（FTS bigram + 向量，key 用 fact-augmented）④原始证据；RRF 融合 + 信任/时效加权（只重排不隐藏）。⑤**agentic 兜底**：多跳/聚合类问题允许 Codex 在只读沙箱里 grep 实体页与证据导出（LongMemEval-V2：文件 + coding agent 72.5% 远胜最佳 RAG 48.5%；Letta 文件系统 agent LoCoMo 74%）；知识更新/截止类问题额外检索"改期/推迟/改为/不做了"等更新词（Honcho dialectic 提示）。
3. **阅读单元是完整情节**（整段话题串/会议议题段），不是片段（GBrain 片段包 −8pt）。
4. 回答规则：每个结论带 `[evidence_id]`；找不到证据 → **明确弃答**并说明查过哪些源（LongMemEval abstention；"X 已经同意了"这类无证据断言是工作分身最伤的错误）；遇到 contested 声明必须同时给出两边与日期。
5. 对"我/分身自己说过什么"的问题，优先检索本人发出与分身代发的证据（LongMemEval single-session-assistant 是 Zep 掉分最多的类别）。

### 9.6 承诺追踪（Proactive discovery 的燃料）

| 信号（飞书/工具专属） | 检测器 | 生成的 loop |
|---|---|---|
| 话题串最后一条实质消息来自对方、本人被 @ 或在 1:1、≥4 工作小时未回 | 确定性状态机（GBrain 线程状态机移植，阈值改为工作时段感知） | `reply_owed_by_me` |
| 本人最后发问、≥1 工作日未回 | 同上 | `awaiting_reply` |
| 本人消息中含承诺语（"我来/我周五前给/包在我身上/明天同步"） | LLM 抽取（带原文引用、截止日期、置信度），现有 `COMMITMENT_RE` 只作预筛 | `i_owe` |
| 他人对本人的承诺（"我明天给你接口文档"） | LLM 抽取 | `owed_to_me` |
| 会议纪要 action item 指派给本人/他人（`lark-cli vc +notes` 的待办） | 结构化导入 | `i_owe` / `owed_to_me` |
| BITS/Codebase MR 指派本人为 reviewer、或本人 MR 被 block/CI 失败 | 结构化 | `review_requested` / `i_owe` |
| Meego 指派给本人、截止临近 | 结构化 | `i_owe`（`due_at` 来自工单） |
| 大群中讨论本人负责模块但未 @ | 模块别名词典（来自 `modules/*.md` 的 aliases + REPOS）确定性命中 | `fyi_owned_module`（只进早报聚合，不打断） |

- **关闭**：回复落地即关（纯"收到/好的/👍"不算回答，但"我看下"会转为 `i_owe` 软承诺）；承诺类需履约证据或用户确认；**关闭 loop 同时让对应 claim 过期**（GBrain）。
- **排序**：紧迫度 = f(截止临近度, 等待时长, 对手方重要度[VIP/上级/外部], loop 数, 是否被催过)；确定性，可 `as_of` 复现。
- **超越 GBrain**：①飞书多源信号（话题/表情/会议/MR/Meego）而非单邮箱；②履约检测（GBrain 明确未做）；③模块所有权雷达（"没 @ 我但在讨论我的模块"）；④与现有 `matters` 打通：loop 是"事实台账"，matter 是"待拍板卡片"，一个 loop 至多一个活跃 matter（沿用 1 会话 1 卡原则）。

### 9.7 评测工具（Eval harness）

- **题库**：`~/.supamec/memory/evals/questions.yaml`，30–50 题，字段：`id, question, as_of, gold_answer, alt_answers, gold_evidence_ids[], category, answerable, split(dev|heldout)`。
- **类别配比**（依据基准调研的失败模式排序）：知识更新 15%、跨源聚合 15%、时间推理 15%、单点事实 15%、弃答/错误前提 12%、归属（谁说的/谁承诺的）10%、偏好/流程 10%、"分身自己做过什么" 8%；另设 **主动发现子集**：回放过去某一天的证据流，检查应出现的 loops/模块讨论是否被发现（MEMTRACK 式，查全率+查准率）。
- **判分**：答对 = 严格判官判对 **且** 至少一个引用 ∈ gold_evidence（或引用片段被校验支持答案）**且** 无引用与答案矛盾；弃答题：只有弃答才算对、可答题弃答算错；判官提示按类别写死，并用"故意错但沾边"的答案做判官校准（LoCoMo 审计：宽松判官接受了 62.81% 的错误答案）。
- **分层指标**（HaluMem 教训：问答错误常源于抽取/更新阶段）：抽取召回（gold 声明是否被抽出）、对账正确率（应取代是否取代）、检索 recall@k（gold evidence 是否被召回）、端到端答对率、主动发现查全/查准。
- **统计纪律**：n=40 时 90% 的 95% 区间约 77–96%，所以**看逐题翻转而不是总分**；`heldout` 子集只用于门控、永不用于调参（GBrain 的预注册 + 封存 held-out 做法）。
- **必须带两条基线**：①无记忆（只给当前消息）②grep 文件 agent（只给原始证据导出 + Codex grep）。MEMTRACK 上 GPT-5 插 Mem0/Zep 几乎零增益，所以**记忆层必须在个人评测上证明自己优于 grep 基线**，否则不值得维护。
- **题目来源**：①开局由用户从真实工作中写 30 题；②分身被问到且用户纠正过的问题；③早报 undo 自动转题；④**金标复核**：gold evidence 被编辑/撤回时自动标记该题待复核（LongMemEval 发过 cleaned 版、LoCoMo 6.4% 金标错误）。
- **何时跑**：每晚 dream 后（门控）；改动抽取提示/谓词词表/检索参数时（离线 A/B，paired bootstrap）。

### 9.8 从现状迁移的最小路径（建议顺序）
1. 先落 `evidence` + `episodes` + CJK bigram FTS（替换 `memory.search()` 线性扫描与 `unicode61` 中文分词问题）。
2. 落 `loops` 确定性检测器（零 LLM，最快见效：回复债、等回复、MR review）。
3. 落 `claims` + 谓词词表 + 对账；把 `knowledge_facts` 迁为 claims 的一个来源。
4. 实体页投影 + 早报 + undo；把 `MEMORY.md/CONTACTS.md` 拆成 `people/*.md`、`me.md`。
5. 评测集 30 题 + nightly 门控；之后才开 L2 夜梦的 LLM 阶段（先有尺子再有梦）。
6. 最后做 R/U 规则提案（风格学习）与 insights。

### 9.9 风险与未决问题【推断】
- 谓词词表的覆盖度：词表外的句子只能落 `predicate=note`（不参与取代），需要靠评测发现缺口再扩表。
- Codex 作为抽取器的成本/延迟与 JSON 稳定性：需要"全有或全无"屏障 + 重试 + 每日预算。
- 隐私：T2 大群全文默认不落盘；向量/摘要外发给模型的范围需与用户确认（GBrain memory-boundaries 的提醒）。
- 履约检测的误关：一律"提议关闭 + 用户确认"，不自动关闭承诺类 loop。

---

## 十、主要一手来源索引

- **Letta / MemGPT**：<https://arxiv.org/abs/2310.08560>；<https://arxiv.org/abs/2504.13171>；<https://www.letta.com/blog/sleep-time-compute>；<https://www.letta.com/blog/memory-blocks>；<https://www.letta.com/blog/context-repositories>；<https://docs.letta.com/concepts/memfs/index.md>；<https://docs.letta.com/configuration/memory/index.md>；<https://docs.letta.com/agent-sdk/memory/index.md>；<https://github.com/letta-ai/context-constitution>；<https://github.com/letta-ai/letta>（README，V1 已归档到 `archive` 分支：`letta/constants.py`、`letta/functions/function_sets/base.py`、`letta/prompts/system_prompts/sleeptime_v2.py`）；<https://github.com/letta-ai/letta-code>（`src/agent/subagents/builtin/reflection-v2.md`、`src/reflection-settings.ts`、`src/skills/builtin/maintaining-core-memory/SKILL.md`、`maintaining-deferred-memory/SKILL.md`）。
- **GBrain**（<https://github.com/garrytan/gbrain>，master）：`docs/guides/{dream-patterns,morning-note,open-loops,core-memory,memory-trust,page-anatomy,brain-vs-memory,pinned-questions}.md`、`docs/takes-vs-facts.md`、`docs/protocol/MEMORY_VERBS_v1.md`、`docs/eval/{TIME_AWARE_RETRIEVAL_RESULTS,ANSWER_PACKET_RESULTS}.md`、`docs/eval/decisions/{supersession-threshold-dev,p5-delta-2026-10-05}/`、`docs/research/2026-11-20-entity-dedupe-head-to-head.md`、`docs/plans/2026-10-14-001-feat-proactive-brief-d5-plan.md`、`src/core/cycle/phase-table.ts`、`src/core/cycle/phases/consolidate.ts`、`rust/docs/store/dream.md`、`skills/conventions/salience-and-recency.md`。
- **Zep/Graphiti**：<https://arxiv.org/abs/2501.13956>；<https://github.com/getzep/graphiti>（`graphiti_core/prompts/dedupe_edges.py`、`utils/maintenance/edge_operations.py`、`utils/maintenance/temporal_edge_utils.py`、`search/search_config.py`）。
- **Mem0**：<https://arxiv.org/abs/2504.19413>；<https://docs.mem0.ai/migration/oss-v2-to-v3>；<https://github.com/mem0ai/mem0>（`mem0/configs/prompts.py`）。
- **Honcho**：<https://github.com/plastic-labs/honcho>（`src/config.py: DreamSettings`、`src/dreamer/`、`src/deriver/prompts.py`、`src/dialectic/prompts.py`）；<https://honcho.dev/evals>。
- **Supermemory**：<https://supermemory.ai/docs/concepts/graph-memory>；<https://supermemory.ai/research>。**Hindsight**：<https://arxiv.org/abs/2512.12818>；<https://github.com/vectorize-io/hindsight>。**Cognee**：<https://docs.cognee.ai/core-concepts/main-operations/improve>。**A-MEM**：<https://arxiv.org/abs/2502.12110>。**MemOS**：<https://arxiv.org/abs/2507.03724>；<https://github.com/MemTensor/MemOS>。**LangMem**：<https://github.com/langchain-ai/langmem>。**MIRIX**：<https://arxiv.org/abs/2507.07957>。综述：<https://arxiv.org/abs/2512.13564>。
- **产品**：ChatGPT <https://help.openai.com/en/articles/8590148-memory-in-chatgpt>、<https://help.openai.com/en/articles/6825453-chatgpt-release-notes>；Claude <https://support.claude.com/en/articles/11817273>、<https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool>、<https://platform.claude.com/docs/en/managed-agents/dreams>、<https://code.claude.com/docs/en/memory>；Grok Bot <https://docs.grok.com/grok-bot/overview>；Orca <https://github.com/stablyai/orca>（`src/main/bots/bot-memory-tidy-up.ts`、`src/shared/bots/bot-tidy-up.ts`）；rakazo <https://github.com/elie222/rakazo/blob/main/docs/memory.md>；OpenClaw <https://docs.openclaw.ai/concepts/dreaming>、<https://docs.openclaw.ai/concepts/memory-architecture>、<https://docs.openclaw.ai/concepts/memory-provenance>、<https://docs.openclaw.ai/reference/memory-config>。
- **基准**：LongMemEval <https://arxiv.org/abs/2410.10813>；LongMemEval-V2 <https://arxiv.org/abs/2605.12493>；LoCoMo <https://arxiv.org/abs/2402.17753>、审计 <https://github.com/dial481/locomo-audit>；LoCoMo-Plus <https://arxiv.org/abs/2602.10715>；MemoryAgentBench <https://arxiv.org/abs/2507.05257>；BEAM <https://arxiv.org/abs/2510.27246>；MEMTRACK <https://arxiv.org/abs/2510.01353>；HaluMem <https://arxiv.org/abs/2511.03506>；判官/提示敏感性 <https://arxiv.org/abs/2611.19199>。
