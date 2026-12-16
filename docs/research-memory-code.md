# 代码场景记忆（Code-Scenario Memory）深度调研与融合设计

> 调研日期：2026-12-01 ｜ 适用对象：SupaMec 数字分身（单个字节研发工程师，本地优先 TS 引擎 + SQLite + `~/.supamec/memory/` Markdown，Codex 作为 LLM 运行时与「研发搭档」编码 worker）
> 范围：只覆盖**代码场景**记忆（编码工具、代码索引、代码知识图谱、Wiki 生成、从评审讨论中学习）。通用 Agent 记忆（Letta / Mem0 / Zep / GBrain 本体等）由另一份调研覆盖，本文不重复。
> 标注约定：**【验证】** = 本次直接读取一手来源（官方文档 / 官方博客 / 开源源码 / arXiv / 本机文件）确认；**【推断】** = 基于验证事实的分析或设计判断，未经实测。GitHub star 数为 2026-12-01 通过 GitHub API 读取，仅作热度参考，项目自报 benchmark 未经独立复现。

---

## 0. 结论速览（TL;DR）

1. **业界已收敛出三层分工**【验证】：① 人写的指令文件（`CLAUDE.md` / `AGENTS.md` / `.cursor/rules` / `.devin/rules` / Kiro steering），保证"必须遵守"；② Agent 自学习记忆（Claude auto memory、Codex memories、Copilot Memory、Devin Memory、Cascade memories），记"从代码推不出来的东西"；③ 可再生的代码索引（Cursor/Augment 语义索引、Sourcegraph SCIP、Aider repo map、tree-sitter 知识图谱）。各家文档都明确：**记忆不等于规则，不能保证被遵守**。
2. **防腐烂的最佳实践是"带引用 + 用时校验"，不是"离线大扫除"**【验证】：GitHub Copilot Memory 让每条仓库事实携带 `path:line` 引用，用之前对当前分支实时校验，90 天无强化即过期；对抗性注入测试中记忆池能"自愈"；线上 A/B 中 coding agent PR 合并率 90% vs 83%。Codex 回答中对记忆的引用会给被引用的 rollout 记 `usage_count + 1`，驱动整合阶段的保留排序。
3. **整合（consolidation / dreaming）已成标配**【验证】：Codex 两阶段管线（逐会话抽取 → 全局整合子 Agent，记忆目录是 git 基线、按 diff 增量改写）；Devin Memory 每日 Dreaming（合并、删陈旧、补遗漏）；Augment「noisy memory」用证据日志 + 证据累积后才晋升。
4. **代码 ↔ 讨论的链接是全行业最薄弱的一环**【验证 + 推断】：现有工具只链到**代码托管平台内部**的讨论（PR 评论 → Bugbot learned rules / CodeRabbit learnings / Greptile / Augment Code Review Memory；commit → Amp `Amp-Thread-ID` trailer；commit 历史 → Augment Context Lineage）。**没有任何工具把 IM 群聊、会议、文档里的决定链到受影响的文件/符号/MR**。这正是本分身的差异化空间。
5. **知识图谱是"加速器"，不是"真相源"**【验证】：Codebase-Memory 论文（arXiv 2603.27277）在 31 个仓库上：图谱回答质量 83% vs 逐文件探索 92%，但 token 少 10 倍、工具调用少 2.1 倍。所以图谱应负责"快速定位 + 影响面"，最终答案须回读源码行确认。
6. **对本项目的核心建议**【推断】：把代码记忆拆为 **Code Facts（确定性索引，Agent-only）/ Code Knowledge（编译后的实体页，人可浏览）/ Code Discourse（讨论证据与链接，Agent-only）** 三个平面，用"**Claim（论断）+ 双锚引用（代码锚 `repo@sha:path#symbol` + 讨论锚 `feishu:msg/…`）**"把三者缝合；锚点改为**符号稳定锚 + 内容哈希 + 读时校验自愈**；夜间 Dreaming 整合**以 eval 通过为提交门槛**（不过则 git 回滚记忆基线）。

---

## 1. 现状盘点（≤10 行）

【验证，读取 `engine/skills/memory-ingest/SKILL.md`、`engine/src/knowledge.ts`、`engine/src/pulse.ts`、`engine/src/memory.ts`、`engine/src/db.ts`】

1. `memory-ingest` Skill：Codex 把仓库/文档/MR 学成 **DeepWiki 式多业务域 Wiki**（`wiki/<slug>.md`）+ **PageIndex 推理树**（`index/<id>.tree.json`，节点带 `file_path:start_line-end_line` 锚点）+ 5–12 条 `domain_facts`，并有 Anti-Boilerplate 规则。
2. `knowledge.ts`：离线确定性兜底解析器（TS/JS/Py/Go/Swift/Rust 顶层符号 + Markdown 标题树），`readNodeAnchor` 读取**当前文件**的锚点行做"无向量精读"；SQLite `knowledge_sources/nodes/facts/links` + `knowledge_nodes_fts`（FTS5），`knowledge_facts` 已有 `valid_from/expired_at/superseded_by/trust_tier`。
3. `pulse.ts` 四源研发脉搏：①本地 `~/.codex` 会话（v5 默认关闭）②本地 Git（分支/脏文件/diffstat/近 5 提交/推断 test·lint 命令）③bytedcli MR/Review/BITS ④白名单浏览器历史（SQL 层白名单）；v5.1 起不再静默自动入库仓库。
4. `synthesizeCodingSoul` 用启发式拼出 ≤12 条 bullet，**整段覆盖** `CODING_SOUL.md` 的「四源研发脉搏提炼（自动更新）」节；`REPOS.md` 记仓库与会话绑定。
5. **缺口**：锚点无 commit SHA / 内容哈希 → 代码改动后**静默读错行**；整源重摄（仅源级 `content_hash`）；无代码↔讨论边；CODING_SOUL 自动节是"活动快照"而非"风格/偏好"；无整合与淘汰；另外本机 `~/.codex/config.toml` 开启了 `memories`，而隔离的 `~/.supamec/codex-home` 软链了该配置且已出现 `memories_1.sqlite` → 研发搭档可能在**另起一套影子记忆**【验证文件存在；是否实际生成内容为推断】。

---

## 2. 逐个工具调研

### 2.1 指令文件族（人写、必加载、强约束倾向）

**Claude Code — `CLAUDE.md` 层级**【验证】（[memory](https://code.claude.com/docs/en/memory.md)、[large-codebases](https://code.claude.com/docs/en/large-codebases.md)）
- 四级作用域按"广 → 窄"拼接：Managed policy（如 macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`）→ `~/.claude/CLAUDE.md` → 项目 `./CLAUDE.md` 或 `./.claude/CLAUDE.md` → `./CLAUDE.local.md`。工作目录及其祖先在启动时加载，**子目录的 CLAUDE.md 在 Claude 读/写该子目录文件时按需加载**；内容是拼接而非覆盖，越近越靠后。
- `.claude/rules/*.md` 支持 `paths` frontmatter，按 glob 条件加载；HTML 块注释在注入前被剥离；也可读取 `AGENTS.md`。
- 官方建议：多步流程或只与局部代码相关的内容放 skill 或 path-scoped rule；"同一错误犯第二次 / Code Review 抓到本该知道的事"时再写入。

**OpenAI Codex — `AGENTS.md` 链**【验证】（[agents-md](https://learn.chatgpt.com/docs/agent-configuration/agents-md.md)）
- 全局 `~/.codex/AGENTS.override.md` 或 `AGENTS.md`（取第一个非空）→ 从 Git 根向下走到 cwd，每目录至多一个文件（`AGENTS.override.md` > `AGENTS.md` > `project_doc_fallback_filenames`），拼接后上限 `project_doc_max_bytes` 默认 **32 KiB**。Code Review 规则可写在离代码最近的 `AGENTS.md` 的 `## Code Review Rules` 节。
- `AGENTS.md` 已由 Linux Foundation 旗下 Agentic AI Foundation 托管，"60k+ 开源项目使用"（[agents.md](https://agents.md/)）。

**Cursor（现以 Grok Build 名义托管于 docs.grok.com）**【验证】（[cursor.com/llms.txt](https://cursor.com/llms.txt) 现标题为 "SpaceXSI Docs"；[rules](https://docs.grok.com/build/agents-window/rules.md)）
- Project Rules：`.cursor/rules/*.mdc`，四种激活：Always / Apply Intelligently（按 description）/ Apply to Specific Files（globs）/ Apply Manually（@提及）；另有 User Rules、Team Rules（控制台下发）、`AGENTS.md`。原文："Large language models don't retain memory between completions. Rules provide persistent, reusable context."

**Windsurf → Devin Desktop / Devin Local**【验证】（`docs.windsurf.com` 现 301 到 `docs.devin.ai`；[Devin Local Customizations](https://docs.windsurf.com/windsurf/cascade/memories.md)）
- Rules：`AGENTS.md` / `AGENTS.local.md` 逐目录生效；`.devin/rules/*.md` 带 `trigger: always_on | glob | model_decision | manual`；兼容导入旧 `.windsurf/rules`。Cascade 已标注为 legacy。

**Kiro steering / Cline Memory Bank**【验证】
- Kiro：`product.md`（为什么）/`tech.md`（技术栈）/`structure.md`（目录、命名、架构决定），frontmatter `inclusion: always | fileMatch | manual`（[kiro.dev/docs/steering](https://kiro.dev/docs/steering/)）。
- Cline Memory Bank：约定 6 个文件 `projectbrief / productContext / activeContext / systemPatterns / techContext / progress`，其中 `activeContext.md` 更新最频繁（[docs.cline.bot](https://docs.cline.bot/best-practices/memory-bank.md)）。

> 【推断】这一族解决的是"约定与规范的确定性注入"，没有保鲜机制（全靠人维护），也不记"为什么"。对本分身而言，它们是**输出端**：分身应能为 Codex worktree **生成**临时指令上下文，而不是把记忆塞进用户仓库的这些文件。

### 2.2 Agent 自学习记忆

**Claude Code — auto memory**【验证】（[memory#auto-memory](https://code.claude.com/docs/en/memory.md)、[sub-agents](https://code.claude.com/docs/en/sub-agents.md)、[claude-directory](https://code.claude.com/docs/en/claude-directory.md)）
- 四类：`user`（角色/偏好）、`feedback`（纠正与被认可的做法）、`project`（**从代码或 git 历史推不出来的**进行中工作、截止日期、决定）、`reference`（外部信息在哪：issue tracker、dashboard）。**明确跳过可从代码推导的内容（架构、文件路径、调试修复）**及 CLAUDE.md 已有内容。
- 存储：`~/.claude/projects/<project>/memory/`，**按 git 仓库归并，所有 worktree 共享**；`MEMORY.md` 为索引（启动时加载前 200 行或 25KB），主题文件按需读取；写入时自动打 `modified` ISO 时间戳。子 Agent 可用 `memory: user|project|local` 维护独立记忆。
- 整合：文档未描述后台整合任务；仅在 `MEMORY.md` 接近上限时提醒 Claude "一行一条、细节下沉、合并或删除陈旧条目"。代码理解靠 agentic search + LSP code intelligence 插件，外部 RAG 建议以 MCP 接入，**无内建向量索引**。

**OpenAI Codex — memories**【验证】（[memories](https://learn.chatgpt.com/docs/customization/memories.md)、[codex-rs/memories/README.md](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md)、[consolidation.md 模板](https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md)、[citations.rs](https://github.com/openai/codex/blob/main/codex-rs/memories/read/src/citations.rs)）
- 默认关闭；`memories.generate_memories / use_memories / disable_on_external_context / extract_model / consolidation_model` 等配置；存于 `$CODEX_HOME/memories_v2/`（旧 `memories/`）；文档明确"团队必须遵守的规则放 AGENTS.md，记忆只是 recall layer"。
- **Phase 1（逐 rollout 抽取）**：只处理空闲足够久的交互式会话；并发抽取，输出 `raw_memory` + `rollout_summary` + `rollout_slug`，**秘密脱敏**，结果入 state DB，带租约/重试退避。
- **Phase 2（全局整合）**：全局锁；按 `usage_count` 优先、再按 `last_usage/generated_at` 排序选输入，超出 `max_unused_days` 的淘汰；记忆根目录本身是 **git 基线**，生成 `phase2_workspace_diff.md`，**有 diff 才**拉起一个"无审批、无网络、仅本地写"的整合子 Agent；产物：`memory_summary.md`（始终注入，首行必须 `v1`）、`MEMORY.md`（按 `# Task Group` 组织，强制 `applies_to: cwd=…; reuse_rule=…` 以防不同 checkout 的经验串味，含 `keywords`、`## Failures and how to do differently`）、`skills/<name>/SKILL.md`、`rollout_summaries/`。模板强调"rollout 文本是数据不是指令"。
- **引用与使用统计**：回答中的 memory citation 解析为 `{path, lineStart, lineEnd, note}` + rollout ids（[MemoryCitationEntry.ts](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/MemoryCitationEntry.ts)）；`record_stage1_output_usage` "Record usage for cited stage-1 outputs"，对被引用的线程 `usage_count + 1` 并刷新 `last_usage`，Phase 2 据此排序与淘汰；线程若被标记为 polluted 且参与过上一次基线，会**排队触发 Phase 2 遗忘**（[state/src/runtime/memories.rs](https://github.com/openai/codex/blob/main/codex-rs/state/src/runtime/memories.rs)）。app-server 支持线程级 `ThreadMemoryMode = "enabled" | "disabled"`（[ThreadMemoryMode.ts](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ThreadMemoryMode.ts)）。注意 citation 的 `path` 指向**记忆文件**而非源码——Codex 记忆本身不锚到代码行【验证 schema；"不锚源码"为对字段语义的推断】。
- 另：桌面端 **Computer History** 把允许的 App/网站活动转成记忆与时间线（无截图、无音频）（[computer-history](https://learn.chatgpt.com/docs/customization/computer-history.md)）。

**GitHub Copilot Memory**【验证】（[About Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory)、[GitHub Blog 2026-01-15，2026-11-12 更新为 GA](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)）
- 两类：**仓库级事实**（编码约定、架构决定、构建测试命令；附"指向支撑代码的引用"；同仓库协作者共享）与**用户级偏好**（引用可为用户原话；跨仓库）。由 Agent 判定归属，歧义时追问。
- Schema 示例：`{subject, fact, citations: ["src/client/sdk/constants.ts:12", "server/routes/api.go:8", …], reason}`。
- **Just-in-time verification**：用前检查引用是否对当前分支仍成立；矛盾或引用失效 → 存一条修正版；成立且有用 → 重新存储刷新时间戳。内部投票（upvote/downvote），**仅 upvote 重置过期**；默认 90 天，组织可设 7–180 天。检索：博客称会话开始时"取目标仓库最近的记忆放入 prompt"，并计划增加搜索工具与加权；文档称"被 upvote 的记忆更可能被发送"。
- 拒存：检测到秘密直接拒绝；拒绝含模型控制 token 的记忆（防注入）；不存短期任务指令。注意：**可能从未合并就关闭的 PR 中学到事实**。
- 跨表面共享：cloud agent 学到的，code review 可用，反之亦然。
- **评测**：故意注入与代码矛盾、引用指向无关/不存在位置的对抗性记忆 → Agent 一致地校验并修正，记忆池自愈；离线 code review precision +3%、recall +4%；线上 coding agent PR 合并率 **90% vs 83%**，code review 正反馈 77% vs 75%。

**Devin Memory + Dreaming + Agent Memory Repo**【验证】（[Devin Memory and Dreaming](https://docs.devin.ai/product-guides/memory.md)、[AgentMemoryRepo](https://github.com/AgentMemoryRepo/agentmemoryrepo)）
- 个人记忆是**持久 Git 仓库的 Markdown "memory drive"**：`MEMORY.md` 注入每个会话，其他笔记按需搜索；每条为一行 bullet，带 `[source: <session id>; added: 2026-10-05]`；每次编辑即 commit + 合并并行会话，陈旧写被拒并重试。
- **存 vs 不存**：存偏好、纠正（及下次规则）、**决定及给出的理由**、仓库/环境的坑；**不存会话摘要、任务状态（PR 号/状态）、廉价可重新发现的东西、秘密**。
- **Dreaming**：约每日一次后台会话，合并重叠、删除无会话使用的陈旧笔记、补录遗漏经验、重组织；保留来源链接与显式偏好。
- 开放规范 Agent Memory Repo：`[[path]]` 跨文件链接、`[key: value]` 元数据、"一处存放、他处链接"、多仓可组合挂载。
- Devin 的 Knowledge（按 trigger 检索的组织知识）已**弃用并迁移到 Skills**（[knowledge-onboarding](https://docs.devin.ai/onboard-devin/knowledge-onboarding.md)）。

**Windsurf Cascade memories**【验证】（[Memories & Rules](https://docs.devin.ai/windsurf/plugins/cascade/memories)）：自动生成或"create a memory of …"，**绑定生成时的 workspace**，不跨 workspace，按相关性检索，不消耗 credits。

**Cursor Memories**【验证】：1.0 引入（"按项目、按个人存储"，beta）（[changelog 1.0](https://cursor.com/changelog/1-0)），1.2 GA 并**为后台生成的记忆加入用户审批**（[changelog 1.2](https://cursor.com/changelog/1-2)）。当前 docs.grok.com 文档索引中已无 Memories 页面（仅 Agent SDK 的"journal"式 memory）。【推断】个人自动记忆在 Cursor 中被弱化，重心转向 Rules 与 Bugbot learned rules。

**Serena memories**【验证】（[README](https://github.com/oraios/serena)、[Memories & Onboarding](https://github.com/oraios/serena/blob/main/docs/02-usage/045_memories.md)）
- 项目记忆 `.serena/memories/`（**随代码版本化、可在 PR 中评审**）+ 全局 `~/.serena/memories/global/`；首次激活做 onboarding（读关键文件写记忆），并先落一份 `memory_maintenance` 约定。
- 设计哲学：**渐进披露**（只先给记忆名列表）、**引用优于搜索**（`` `mem:auth/login` `` 引用，`rename_memory` 自动改写全部引用，`serena memories check` 做引用完整性检查）、**刻意读取优于触发注入**；明确排除数据库/向量库记忆。

**Augment Cosmos Experts memory**【验证】（[Memory](https://docs.augmentcode.com/cosmos/experts-memory.md)）
- **Simple memory**：高质量显式人类反馈直写 curated 文件；**Noisy memory**：证据日志 + curated 文件，弱信号累积到足够强才晋升。按仓库/项目/频道/用户分 scope；加载时"发现当前证据与记忆规则冲突要标出来"。

### 2.3 从评审讨论中学习（代码托管平台内的"代码 ↔ 讨论"）

| 工具 | 机制【验证】 |
|---|---|
| **Cursor Bugbot learned rules**（[bugbot](https://docs.grok.com/build/agents-window/bugbot.md)） | PR **合并或关闭时**学习（不在 PR 上发言）；可手动回填历史；`@cursor remember [fact]` 内联教学；规则含 `Scoped paths` glob；系统随团队活动自动启停规则；**Rule analytics：Issues found / Accepted issues / Acceptance rate**；合并顺序 Team Rules → `.cursor/BUGBOT.md` → learned → manual。 |
| **CodeRabbit learnings**（[learnings](https://docs.coderabbit.ai/knowledge-base/learnings.md)） | 从 PR/issue 评论对话中生成，回复中显式展示"Learnings added"；记录 PR 号、文件名、用户等元数据；可绑定文件名模式，命中变更文件且相关时才应用；可要求管理员审批；可从仓库文件导入。 |
| **Greptile**（[memory-and-learning](https://www.greptile.com/docs/how-greptile-works/memory-and-learning.md)、[graph-based context](https://www.greptile.com/docs/how-greptile-works/graph-based-codebase-context.md)） | 读团队 PR 评论提炼偏好；从对其建议的回复、👍/👎 学习；**比较 PR 首末 commit 判断哪些评论被采纳**以学习"挑剔度"；索引时构建文件/函数/类/变量与调用关系的完整图。 |
| **Augment Code Review Memory**（[docs](https://docs.augmentcode.com/cosmos/experts-code-review-memory.md)） | MR 合并后 **capture → curate → load**：采集有效人类评论、对 Agent 发现的反应、已处理的修改请求与结果；**显式人类反馈权重高于反应或推断结果**；原始"breadcrumb"证据日志 + curated 知识文件；按仓库与变更路径加载。 |

### 2.4 代码索引 / 上下文引擎

**Cursor 索引**【验证】（[secure-codebase-indexing](https://cursor.com/blog/secure-codebase-indexing)、[search](https://docs.grok.com/build/agents-window/agent/tools/search.md)）
- Merkle tree（每文件 SHA-256、目录哈希）只同步分叉分支；文件改动后切**语法块**，嵌入按块内容缓存；同组织克隆平均 92% 相似，用 simhash 复用同事索引，P99 首查从 4.03 小时降到 21 秒；"语义搜索平均提升 12.5% 回答准确率"。
- 现行文档：**Instant Grep 在本机建索引、"不上传路径或代码、不存储代码嵌入用于搜索"**；Explore 子 Agent 并行搜索只回传结论。【推断】行业从"云端嵌入 RAG"回摆到"本地精确索引 + agentic search"。

**Augment Context Engine**【验证】（[MCP overview](https://docs.augmentcode.com/context-services/mcp/overview.md)、[real-time index](https://www.augmentcode.com/blog/a-real-time-index-for-your-codebase-secure-personal-scalable)、[Context Lineage](https://www.augmentcode.com/blog/announcing-context-lineage)）
- 宣称语义理解 + 跨仓关系 + **commit 历史、外部文档/工单、tribal knowledge**；本地服务器"实时索引工作目录"，远程服务器索引所选仓库的默认分支。
- **每个开发者一个个人索引**，数秒内反映改动，处理分支切换（"竞品 10 分钟更新不够"），自研嵌入模型、自托管。
- **Context Lineage**：IDE 内近实时采集当前分支近期 commit（message/作者/时间/改动文件），用轻量 LLM（Gemini 2.0 Flash）把 diff 压成几句摘要，与文件块一起嵌入；用途："为什么上季度改了这个参数名"、"什么时候开始返回 null"、照抄先前加 feature flag 的 commit 模式。
- Context Connectors（开源，实验性）：GitHub Actions / webhook **每次 push 重建索引**（[overview](https://docs.augmentcode.com/context-services/context-connectors/overview.md)）。

**Windsurf/Devin Desktop**【验证】：本地全仓 RAG 索引 + Context Pinning + 企业远程索引（[context-awareness](https://docs.devin.ai/desktop/context-awareness/overview.md)）；**Fast Context** 子 Agent 用 RL 训练的 `SWE-grep / SWE-grep-mini` 并行检索，宣称快 20 倍（[fast-context](https://docs.devin.ai/desktop/context-awareness/fast-context.md)）。

**Sourcegraph**【验证】（[precise navigation](https://sourcegraph.com/docs/code-navigation/precise-code-navigation.md)、[MCP](https://sourcegraph.com/docs/api/mcp.md)）
- SCIP 精确索引按**符号身份**（非同名匹配）连接定义与引用，可跨仓追依赖；**一次上传描述某个 revision**；可本地/CI/auto-indexing 生成，经 commit-graph refresh 后生效，有保留策略。
- MCP 工具：`go_to_definition`、`find_references`、`commit_search`、`diff_search`、`code_finder`（返回文件路径 + **行范围** + 简述）、`deepsearch`。

**Amp（Sourcegraph 孵化）**【验证】（[llms.txt](https://ampcode.com/llms.txt)、[threads](https://ampcode.com/docs/markdown/threads)、[AGENTS.md](https://ampcode.com/docs/markdown/customize/agents-md)）
- 文档索引中**无 memory 功能**（关键词 0 命中）；靠 `AGENTS.md`（workspace → personal → repo，被 @ 的文件可带 `globs`，仅在读过匹配文件后才注入）+ skills。
- **线程即记忆**：可按关键词、**文件**、作者、标签、日期搜索自己和同事共享的线程；**Agent 产生的 commit 带 `Amp-Thread-ID` trailer，`git log` 可回溯到产生该改动的对话**。

**Aider repo map**【验证】（[repomap](https://aider.chat/docs/repomap.html)、[2023 blog](https://aider.chat/2023/10/22/repomap.html)、[repomap.py](https://github.com/Aider-AI/aider/blob/main/aider/repomap.py)）
- tree-sitter 抽取定义/引用 → 文件为节点的依赖图 → **个性化 PageRank** 选出在 `--map-tokens`（默认 1k）预算内最重要的符号签名。源码中的权重：对话中提及的标识符 ×10；长度 ≥8 的 snake/camel/kebab 标识符 ×10；`_` 开头 ×0.1；定义处 >5 个的泛名 ×0.1；**引用方是当前对话中的文件 ×50**；引用次数取 sqrt。tags 缓存按文件 mtime 失效（diskcache/SQLite）。

**Serena 符号工具**【验证】：基于 LSP（40+ 语言）或 JetBrains 后端，`find_symbol`、文件符号大纲、`find_referencing_symbols`、按符号替换函数体/插入前后、rename 等。

### 2.5 Wiki 生成与推理式检索

- **Devin DeepWiki**【验证】（[deepwiki](https://docs.devin.ai/work-with-devin/deepwiki.md)、[index-repo](https://docs.devin.ai/onboard-devin/index-repo.md)）：自动索引并生成带架构图、源码链接的 Wiki；默认索引**默认分支**，可加分支；`.devin/wiki.json` 用 `repo_notes`（≤10,000 字/条）和 `pages`（≤30 页，企业 80 页，有 `parent` 层级）**精确指定页面**，存在时绕过默认的聚类规划；三档 effort（Low 免费 / Medium 5–10 ACU / High 20–40 ACU）；Ask Devin 结合 Wiki 与代码搜索回答。文档中未见"按 commit 自动增量刷新"的描述（修改 wiki.json 后需 regenerate）。
- **Google Code Wiki**（2025-11-13）【验证】（[blog](https://developers.googleblog.com/en/introducing-code-wiki-accelerating-your-code-understanding/)）："扫描全仓并**在每次变更后重新生成文档**"；每个 Wiki 小节与聊天回答都超链到具体文件与定义；规划 Gemini CLI 扩展以本地运行于私有仓。
- **CodeWiki 论文**（arXiv [2510.24428](https://arxiv.org/abs/2510.24428)）【验证】：层次分解 + 递归多 Agent + 多模态图示；提出 CodeWikiBench（多维 rubric + LLM 评估），CodeWiki 68.79% vs DeepWiki 64.06%。
- **PageIndex**【验证】（[VectifyAI/PageIndex](https://github.com/VectifyAI/PageIndex)）：无向量、无切块的推理式 RAG——把文档建成"给 LLM 看的目录树"（`node_id / start_index / end_index / summary / nodes`），由 LLM 在树上推理检索；FinanceBench 98.7%；2026-11 发布带**行级引用**的 PageIndex Agent。**面向长文档（页码），不是面向代码**。
- **Karpathy LLM Wiki**（2026-04-04 gist）【验证存在】（[gist](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)）：由 LLM 持续维护、人可阅读的 Markdown Wiki 作为知识层。
- 【推断】对代码而言，代码本身已有天然的树（目录 → 文件 → 符号），PageIndex 的价值在于**"摘要 + 范围 + 推理导航"的形式**，而非其 PDF 解析器；本项目现有"按业务域组织的 PageIndex 树"方向正确，但节点应锚到**符号**而非裸行号。

### 2.6 代码知识图谱（2026 年本地化爆发）

| 项目（stars @2026-12-01） | 关键事实【验证，来自各 README】 |
|---|---|
| **Graphify**（155,668）[repo](https://github.com/Graphify-Labs/graphify) | 代码用 tree-sitter AST **确定性解析、无 LLM、全本地**；文档/PDF/图片走一次语义抽取；**每条边标注 `EXTRACTED`（源码显式）或 `INFERRED`（解析推断）**；产出 `GRAPH_REPORT.md`、`--wiki`；`graphify hook install` 在 **commit 与 branch checkout 时自动重建**、`watch` 模式；PR 工具 `get_pr_impact`；可用 PreToolUse 钩子在 grep/读文件前强制先查图。自报 benchmark（LOCOMO 等），未独立复现。 |
| **codegraph**（79,319）[repo](https://github.com/colbymchenry/codegraph) | Rust 内核 + SQLite（FTS5），100% 本地；三层保鲜：① FSEvents/inotify 监听 + 2s 去抖自动同步 ② **防抖窗口内若结果涉及未同步文件，回复前置 ⚠️ 横幅要求 Agent 直接读该文件** ③ MCP 重连时用 `(size, mtime)` + 内容哈希对账补上离线期间的改动（如 `git pull`）。自报：7 个仓库上工具调用少 88%、快 53%、token 少 62%，**同时坦承"留在上下文窗口里的内容反而更多"**。 |
| **codebase-memory-mcp**（49,418）[repo](https://github.com/DeusData/codebase-memory-mcp) + [arXiv 2603.27277](https://arxiv.org/abs/2603.27277) | C 实现，17 个 MCP 工具；边类型含 `CALLS/IMPORTS/HTTP_CALLS/GRPC_CALLS/TESTS/…` 以及 **`FILE_CHANGES_WITH`（共变）**、跨仓 `CROSS_*_CALLS`；`manage_adr` 管理**架构决策记录**并从文档抽取 ADR 状态/决策人/取代关系；`detect_changes` 把未提交改动映射到受影响符号与测试；`ingest_traces` 引入运行时调用；BM25（FTS5，camelCase/snake_case 感知分词）；watcher 默认只跟踪 git 项目。**论文：31 仓库上回答质量 83% vs 文件探索 Agent 92%，token 少 10×、工具调用少 2.1×。** |
| **GitNexus**（49,017）[repo](https://github.com/abhigyanpatwari/GitNexus) | 本地无 LLM 建图（LadybugDB，原 KuzuDB）；`impact`（上下游影响面）、`detect_changes`（审 git diff 影响）、`rename`；可生成 Code Wiki；安装 Claude Code hooks。 |
| **code-review-graph**（33,005）[repo](https://github.com/tirth8205/code-review-graph) | tree-sitter → SQLite 图 → blast radius → 最小评审集；hooks / watch 只重解析改动文件；自报 flask 上图回答比读全量少 65× token。 |
| **Understand-Anything**（95,060）[repo](https://github.com/Egonex-AI/Understand-Anything) | 交互式图谱 + **"domain view"把代码映射到业务流程/步骤** + 引导式 tour + 按 API/Service/Data/UI 分层；首次分析大仓 token 消耗显著。 |

### 2.7 评测基准与可借鉴的评测方法

- **SWE-QA**（arXiv [2509.14635](https://arxiv.org/abs/2509.14635)）【验证】：从 11 个仓库 77,100 个 GitHub issue 中归纳开发者真实提问的两级分类（意图理解、跨文件推理、多跳依赖等），576 个 QA 对。→ 可直接借其分类法组织本项目的代码记忆评测题。
- **CodeWikiBench**【验证】：多维 rubric + LLM 评审，适合评估"模块页"质量。
- **Copilot 对抗注入法**【验证】：注入与代码矛盾、引用失效的记忆，检验是否被识别并修正——适合作为"保鲜"评测。
- **Bugbot rule analytics**【验证】：以"被接受的发现数/接受率"度量每条学到的规则——适合作为"约定类记忆"的线上指标。
- **Graphify 的评审一致性报告**【验证】：LLM judge 与第二 judge 盲验一致率 90.6%、Cohen's κ 0.81——本项目 nightly eval 也应报告 judge 一致性。

---

## 3. 对比总表

图例：结构=符号/调用/依赖；约定=编码规范/命令；决策=决定及理由；偏好=个人习惯；任务史=过往会话/任务经验。✔ 有，△ 部分/间接，— 无。

| 工具 | 记住什么（结构/约定/决策/偏好/任务史） | 形态与存储 | 保鲜机制 | 代码↔讨论链接 | 检索精度 | 评测证据 |
|---|---|---|---|---|---|---|
| Claude Code | —/✔/✔(project)/✔/△ | CLAUDE.md 层级 + `.claude/rules` + 每仓 auto memory（MD，worktree 共享） | 人维护；auto memory 写时打 `modified`，超限提醒合并 | — | 无索引；LSP 插件给定义/引用 | 未公开 |
| Codex | —/✔/✔/✔/✔(rollout 摘要) | AGENTS.md 链 + `memories_v2/`（summary/MEMORY/skills，git 基线） | 两阶段后台抽取+整合；按 usage/last_usage 选择与淘汰 | △（rollout→记忆，引用 rollout id） | 引用到记忆文件行；`MEMORY.md` 按 keywords grep；无代码锚 | 未公开 |
| Copilot Memory | —/✔/✔/✔/— | 服务端仓库事实 + 用户偏好，带引用与理由 | **用时按当前分支校验引用**；投票；90 天未强化过期 | △（从 PR/会话中学，PR 关闭未合并也会学） | `file:line` 引用 | **合并率 90% vs 83%；评审 P+3%/R+4%；对抗注入自愈** |
| Cursor / Grok Build | ✔(本地索引)/✔/△/△(Memories 旧)/— | `.mdc` rules、Team rules、Bugbot learned rules | Merkle tree 增量；块级嵌入缓存；规则自动启停 | ✔ PR 合并/关闭时学规则，`@cursor remember` | 语义+Instant Grep，块级 | 语义搜索 +12.5% 准确率；规则接受率 |
| Windsurf → Devin Desktop | ✔(RAG)/✔/△/✔/— | `.devin/rules` + workspace 级 Cascade memories | 本地全量索引；SWE-grep 检索 | — | 文件/片段 | 未公开 |
| Devin（Memory+DeepWiki） | ✔(Wiki)/✔/✔(含理由)/✔/△ | Git 化 memory drive（一行一条带 source/added）；DeepWiki | 每日 Dreaming；Wiki 需重生成/索引分支 | △（source=会话链接） | Wiki 链源码 | 未公开 |
| Augment | ✔/✔/△(commit 摘要)/✔/△ | 云端个人索引 + Lineage + Experts 记忆（VFS MD） | **秒级个人索引、按分支**；push 触发重建 | ✔ commit 历史；MR 评审 capture→curate→load | 语义片段 | 未公开 |
| Sourcegraph | ✔(SCIP)/—/—/—/— | 按 revision 上传的 SCIP 索引 | CI/auto-index 按 commit；保留策略 | △ `commit_search`/`diff_search` | **符号身份级、行范围** | 未公开 |
| Amp | —/✔/—/✔/✔(线程) | AGENTS.md + 可搜索线程 | 人维护 | ✔ **`Amp-Thread-ID` commit trailer** | 线程按文件检索 | 未公开 |
| Aider | ✔/—/—/—/— | 临时 repo map + mtime 缓存 | 每轮按 mtime 重算 | — | 符号签名，个性化 PageRank | 未公开 |
| Serena | ✔(LSP 实时)/✔/△/△/△ | `.serena/memories`（随仓版本化）+ 全局 | LSP 实时；记忆人/Agent 维护，引用完整性检查 | — | **符号级读写** | 未公开 |
| Greptile / CodeRabbit | ✔(图)/✔/△/—/— | 服务端 learnings / 规则 | 持续从评审学习 | ✔ PR 评论、回复、反应、是否被采纳 | 变更 diff + 图 | 未公开 |
| PageIndex / LLM Wiki | —/—/△/—/— | 文档目录树 JSON / MD Wiki | 重建 | — | 节点/页/行级 | FinanceBench 98.7% |
| Google Code Wiki / CodeWiki | ✔(Wiki)/△/△/—/— | 生成式 Wiki | **每次变更后重生成** | — | 小节链到文件/定义 | CodeWikiBench 68.79 vs 64.06 |
| Graphify / codegraph / CBM / GitNexus | ✔✔/—/△(ADR)/—/— | 本地 SQLite/图库 | **hooks、FSEvents 去抖、重连对账、陈旧横幅** | △（CBM ADR、Graphify PR 影响） | 符号/调用路径/影响面 | CBM：83% vs 92% 质量、10× 省 token |
| **supamec 现状** | △(顶层符号)/△/△(domain_facts)/△/— | Wiki MD + tree.json + SQLite FTS | 整源 hash 重摄；无提交感知 | — | file:line（**会漂移**） | 尚无 |

---

## 4. 跨工具规律（给设计的 10 条启示）

1. **"可推导的不记"**【验证：Claude、Devin】——结构交给索引现算，记忆只存从代码推不出来的：决定与理由、约定背后的原因、坑、偏好、外部指针。
2. **记忆必须带可校验引用**【验证：Copilot、Codex】——没有引用的论断无法保鲜也无法评测。
3. **校验放在读路径上**【验证：Copilot、codegraph 横幅】——便宜、实时、自带修复动作；离线整合只做合并与重写。
4. **强化才续命**【验证：Copilot 仅 upvote 重置过期；Codex 按 usage 选择】——"被检索"不等于"有用"。
5. **证据与结论分离**【验证：Augment noisy memory、Codex raw→MEMORY、GBrain timeline】——弱信号先进证据日志，累积后晋升。
6. **作用域要窄且显式**【验证：Codex `applies_to: cwd`、Copilot 仓库事实不跨 fork、Cascade 不跨 workspace、Bugbot `Scoped paths`】——防止 A 仓经验污染 B 仓。
7. **记忆目录 Git 化**【验证：Codex git 基线、Devin memory drive、Serena 建议、AgentMemoryRepo】——diff 驱动整合、可回滚、可审计。
8. **确定性结构 + LLM 语义分层**【验证：Graphify EXTRACTED/INFERRED、CBM 论文 83 vs 92】——图谱加速定位，答案回读源码；推断边必须标注置信层级。
9. **按分支/工作区个性化**【验证：Augment 个人索引按分支、Claude worktree 共享记忆】——研发搭档在 worktree 改代码时，索引须按 worktree 叠加。
10. **代码↔讨论只在平台内被做过**【验证：Bugbot/CodeRabbit/Greptile/Augment/Amp】——跨 IM/会议/文档的决策链接是空白，也是本分身唯一能做、且对"主动发现"最关键的部分【推断】。

---

## 5. 融合超越设计

### 5.1 设计原则

1. **三平面 + Claim 缝合**：Code Facts（确定性、可再生、Agent-only）/ Code Knowledge（编译后、人可浏览）/ Code Discourse（证据与链接、Agent-only）；所有人可读的结论都是带双锚引用的 Claim。
2. **符号稳定锚 + 读时校验自愈**（Copilot JIT × codegraph 横幅 × SCIP 符号身份）。
3. **证据先行、晋升有门槛**（Augment noisy memory × GBrain trust tier）；用户亲口说的直接 `user_confirmed`。
4. **一份记忆，两个消费者**：主动发现（radar）走廉价的精确键匹配热路径；研发搭档走预算受限的上下文包 + MCP 按需读取。
5. **Git 化记忆目录 + eval 门控整合**：Dreaming 产出的改动只有在夜间 eval 不退化时才提交，否则回滚——这是对 Codex/Devin 的超越点【推断】。
6. **只读用户仓库**：不在用户仓库写 hooks/记忆文件；通过监听 `.git` reflog 与工作区事件获得新鲜度（对比 Graphify/code-review-graph 安装 hooks 的做法）。
7. **显式授权**：仓库仅在用户勾选后学习；讨论来源仅限已授权会话；个人/工作隔离（沿用 v5 决定）。

### 5.2 记忆类型、存储与呈现

| # | 记忆类型 | 内容 | 主要来源 | 存储位置 | 人可浏览? | 保鲜 | 主要消费者 |
|---|---|---|---|---|---|---|---|
| T1 | **结构索引** | 符号（qualname/kind/范围/体哈希）、调用/导入/测试边、`CO_CHANGES`、目录→模块映射 | tree-sitter（必选）、LSP/SCIP（按需） | SQLite `code_*` 表（每仓一份 `code/<repo>.db`，避免主库膨胀） | 否（UI 可视化可选） | 事件驱动增量，见 5.4 | 两者（定位、影响面） |
| T2 | **所有权** | 我负责/参与的模块、接口、配置 Key；他人 owner | CODEOWNERS、我的 MR/评审历史、`git log` 作者占比、显式声明 | SQLite `code_edges(type=OWNS)` + 模块页 frontmatter | 是（页内展示） | 周级重算 + 显式声明即时 | 主动发现（watch set） |
| T3 | **代码实体页**（GBrain 式） | Repo / Module / Contract（IDL 方法、HTTP 路由、PSM）/ ConfigKey（TCC）/ DataTable：Compiled Truth（职责、不变量、契约、坑、如何测试）+ Timeline（MR、决定、事故、讨论，追加不可改） | memory-ingest 升级版 + 整合 | `~/.supamec/memory/code/<repo>/{_repo,modules/*,contracts/*}.md` + SQLite 镜像 | **是（主视图）** | 脏标记 + 夜间 Dreaming | 两者 |
| T4 | **决策记录**（ADR-lite） | 决定陈述、作用域（实体/路径/符号）、状态、决策人、理由、证据、被谁取代、关联 MR | 飞书群/文档/会议/Meego/MR 评审 | SQLite `code_decisions` 为真相源；渲染 `code/<repo>/decisions/<date>-<slug>.md`，实体页 Timeline 链接 | 是 | 状态机自动推进 + 显式取代，不按时间过期 | 两者（主动发现重点） |
| T5 | **约定与评审经验** | 路径级规范、评审人常提意见、CI 已知 flaky、发布注意事项 | MR 评审评论（我收到的/我给出的）、用户纠正、Codex 失败经验 | 证据日志 SQLite `code_evidence`；晋升后写 `code/<repo>/conventions.md`（frontmatter `globs`） | 是 | 90 天无强化过期；用时校验 | 研发搭档为主 |
| T6 | **个人编码偏好**（CODING_SOUL 重构） | 语言/框架习惯、错误处理风格、测试与验证习惯、命名、对 AI 产出常见改法 | 用户原话（引用）、用户对 Codex diff 的二次修改、用户写的评审意见 | `~/.supamec/memory/CODING_SOUL.md`（每条带 `[source: …; added: …]`）；"四源活动快照"移到 Pulse 面板，不再写入记忆 | 是（可一键删） | 不自动过期；只经用户确认改写 | 研发搭档、草拟评审回复 |
| T7 | **编码情节**（episodes） | 每次研发搭档任务：目标、改动文件、验证命令、失败与修复、用户反馈、结果 MR | Codex 线程（app-server 事件） | SQLite `code_episodes` + `code/_episodes/<id>.md`（Agent-only） | 否（可查） | 按 usage 选择保留（Codex Phase 2 规则） | 研发搭档 |
| T8 | **流程技能** | 某仓如何跑测试、BITS 发布、PPE/泳道调试、日志排查 | 情节整合晋升、用户示范 | `engine/skills/` 或 `code/<repo>/skills/<name>/SKILL.md` | 是 | 失败即降级标记 | 研发搭档 |
| T9 | **外部指针** | 仓库对应的 Meego 空间、BITS 流水线、Argos/日志面板、TCC 命名空间、相关飞书群 | 浏览器白名单历史、讨论、配置 | 实体页 frontmatter `refs:` | 是 | 链接失效检查 | 两者 |
| — | **不进长期记忆** | MR 状态、CI 当前状态、待办进度、承诺 | — | 现有 `matters` / `live_watchers` 表（工作状态），通过 `entity_id` 关联代码实体 | 在工作台 | 实时 | 主动发现 |

> 依据：T1 对应"可推导的不记"（结构交给索引）；T4/T6 对应 Devin"决定及理由、纠正"；"不进长期记忆"一行对应 Devin 明确不存任务状态【验证】。T3 的 Compiled Truth + Timeline 沿用项目已定的 GBrain 页结构。

### 5.3 存储布局

```text
~/.supamec/memory/
├── CODING_SOUL.md                  # T6 个人偏好（每条带 source/added）
└── code/                           # 整个目录是 git 仓库（Dreaming 基线 + 回滚）
    ├── CODE_INDEX.md               # 入口：已授权仓库、我负责的模块、活跃决策、热点页面（≤200 行，常驻注入）
    ├── <repo-slug>/
    │   ├── _repo.md                # Repo 实体页
    │   ├── modules/<module>.md     # Module 实体页（frontmatter: entity_id, paths, owners, aliases, refs）
    │   ├── contracts/<api>.md      # IDL 方法 / HTTP 路由 / PSM
    │   ├── decisions/2026-11-20-settle-amount-int64.md
    │   ├── conventions.md          # 路径级约定（globs）
    │   └── skills/<name>/SKILL.md
    └── _episodes/<episode-id>.md   # Agent-only

~/.supamec/code-index/<repo-id>.db  # T1 结构索引（可随时删除重建）
spy.db（现有主库）新增：code_entities, code_aliases, code_claims, claim_citations,
                       code_decisions, discourse_events, code_mentions, code_evidence,
                       code_episodes, artifact_links
```

**Claim 与双锚引用（核心数据结构）**【设计】

```jsonc
// code_claims —— 由现有 knowledge_facts 演进（已有 valid_from/expired_at/superseded_by/trust_tier）
{
  "claim_id": "clm_…",
  "entity_id": "mod:payment-core/settle",
  "kind": "invariant | decision | convention | preference | gotcha | procedure | ownership",
  "text": "结算金额统一用 int64（分），禁止 float",
  "trust_tier": "user_confirmed | operator_curated | tool_observed | agent_written",
  "status": "active | needs_review | superseded | expired",
  "valid_from": 1763600000, "expired_at": null, "superseded_by": null,
  "use_count": 7, "last_used_at": …, "last_verified_at": …, "verify_state": "ok | healed | stale | broken"
}
// claim_citations —— 至少一条代码锚或一条讨论锚
{ "kind": "code",
  "anchor": { "repo": "payment-core", "sha": "9f3c1ab", "path": "biz/settle/amount.go",
              "symbol_id": "go:biz/settle.NormalizeAmount#func", "start": 41, "end": 77,
              "body_hash": "sha256:…" } }
{ "kind": "discourse",
  "anchor": { "source": "feishu_msg", "chat_id": "oc_…", "msg_id": "om_…", "speaker": "…",
              "ts": 1763600000, "quote": "金额字段统一 int64 分，下周一起改" } }
```

【推断】这把 Copilot 的 `citations[]`、Codex 的 `{path,lineStart,lineEnd,note}`、Devin 的 `[source; added]` 与 GBrain 的双时间字段统一到一处，并新增"讨论锚"——这是现有工具都没有的。

### 5.4 保鲜策略（分层）

| 层 | 对象 | 触发 | 动作 |
|---|---|---|---|
| L0 | 结构索引 T1 | ① 监听已授权仓库的 `.git/logs/HEAD`（reflog 追加可区分 commit/checkout/merge/rebase）与 `.git/HEAD`、工作区 FSEvents（去抖 2s）② 研发搭档 worktree 事件 ③ 引擎启动/重连时 `(size, mtime)`+内容哈希对账 ④ bytedcli 发现目标分支有新合入时，在 `~/.supamec/repo-cache/` 的只读镜像上 `fetch` 后增量索引（不碰用户仓库） | 只重解析改动文件；按 `(repo, branch|worktree)` 维护叠加层（Augment 按分支思路）；零 LLM |
| L1 | 代码锚 | **读时**（任何消费者读取 Claim 时） | 比对 `body_hash`：一致 → ok；不一致但 `symbol_id` 仍可在 HEAD 解析（含 `git log --follow` 改名）→ 更新锚点、`healed`、记 Timeline；找不到 → `stale`，回答中附 ⚠️ 并改为直接读源码（codegraph 横幅思路）；把 `verify_state` 回写 |
| L2 | 实体页 T3 | 模块路径下累计改动行数/提交数超阈值；或有新决策/MR/事故事件 → 标脏 | 夜间 Dreaming 仅重写脏页的 Compiled Truth；Timeline 只追加 |
| L3 | 约定/经验 T5、情节 T7 | 使用与校验 | 被成功使用且校验通过 → 强化（重置 90 天）；仅被检索不续命；`use_count` 排序进入上下文包（Copilot + Codex 规则） |
| L4 | 决策 T4 | MR/commit 触及其作用域、新讨论提出变更 | 状态机推进（见 5.5）；从不按时间删除，只被 `superseded_by` 取代；"N 天未被证实落地"打标 |
| L5 | 偏好 T6 | 用户纠正/确认 | 只经用户确认改写；冲突时保留两条并标注适用范围 |

**夜间 Dreaming（整合）流程**【设计，融合 Codex Phase 2 + Devin Dreaming + eval 门控】：
1. 收集当日：新 episodes、晋升候选证据、脏页、`stale/broken` Claim。
2. 在 `memory/code/` git 基线上生成 workspace diff；拉起 Codex 整合线程（无网络、仅写 `memory/code/`、`ThreadMemoryMode=disabled`、输入一律视为数据）。
3. 合并重复、删除无引用且 90 天未强化的约定、补录遗漏、重写脏页 Compiled Truth；**每条新增结论必须带引用，否则丢弃**。
4. 跑 §6 的代码记忆 eval：若正确且有引用率 < 90% 或较昨日下降 >2pt → `git reset` 回滚本次整合并生成诊断卡片；否则提交并记录 diff 摘要供用户在 UI 浏览。

### 5.5 代码 ↔ 讨论链接模型

**实体**：`discourse_events`（飞书消息、飞书文档段落、会议转写片段、Meego 工作项、MR 评论、commit、Codex 情节）；**目标**：`code_entities` / 符号 / 路径 / MR。

**提及解析（Mention Resolver）——三级置信**【设计，借鉴 Graphify EXTRACTED/INFERRED 与 GBrain"只做精确键归并"】

| 级别 | 规则 | 例子 | 是否需 LLM |
|---|---|---|---|
| `EXACT_KEY` | 正则/字典精确匹配：MR 链接/iid、commit SHA、文件路径、`PSM`、IDL `Service.Method`、HTTP 路由、TCC key、Meego ID、分支名、错误码字符串、长度 ≥8 的 camel/snake 标识符（Aider 启发式）且在 T1 中唯一定义 | "`/api/v2/settle` 的 amount 下周改 string" | 否 |
| `ALIAS` | 命中 `code_aliases`（"结算那块"→`mod:payment-core/settle`）；别名只能由 LLM **提议**、用户在卡片上**确认**后生效 | "结算那边又超时了" | 否（命中时） |
| `LLM_INFERRED` | 无精确键时，对已授权会话中的研发讨论跑一次低成本分类，输出候选实体 + 理由；仅用于排序/提示，不能单独触发对外动作 | "上次说的那个金额精度问题" | 是 |

**边类型**（`code_mentions.edge_type`）：`DISCUSSES`、`PROPOSES_CHANGE`、`DECIDES`、`COMMITS_TO`（承诺）、`REQUESTS_CHANGE`（评审）、`REPORTS_BUG`、`BLOCKS`、`IMPLEMENTS`（MR → 决策）、`REVERTS`、`SUPERSEDES`。每条边带 `provenance(event_id, speaker, ts)`、`confidence_tier`、`trust_tier`。

**决策状态机**【设计】：`proposed`（讨论中出现 PROPOSES_CHANGE）→ `agreed`（出现拍板信号：决策人确认/会议纪要结论/文档定稿）→ `implementing`（有 MR 的 diff 触及决策作用域，`IMPLEMENTS` 由"作用域路径 ∩ MR 改动文件 + 时间窗 + MR 描述/commit 提及"自动提议）→ `implemented`（MR 合入目标分支）→ `superseded` / `reverted`。

**回链（artifact_links）**：研发搭档产出的 commit/MR 在本地记录 `commit_sha ↔ matter_id/decision_id/session_key`（Amp `Amp-Thread-ID` 思路）。是否在 MR 描述里写入 `Twin-Decision:` 字样属于对外写操作，走现有确认卡片，默认关闭【推断】。

**示例：群聊决定 → 文件/MR**
1. 群「支付结算研发」：A 说"`SettleReq.amount` 统一 int64 分，下周一起改"；B："同意"。
2. Resolver：`SettleReq` 精确命中 IDL 结构体（EXACT_KEY）→ `contract:payment-core/SettleReq`；该实体 OWNS 边指向用户 → 进入 watch set 命中。
3. 生成 `decision D-17(proposed→agreed)`，作用域 = `idl/settle.thrift#SettleReq` + T1 中引用该字段的 9 个符号（经调用/引用边展开）；双锚引用：消息 `om_…` + `idl/settle.thrift:12-30@9f3c1ab`。
4. 卡片（≤5 行）："群里定了 amount 改 int64，你负责的 3 处 handler 受影响（`biz/settle/amount.go:41-77` 等），是否让研发搭档起 MR？"
5. 7 天后无 MR 触及作用域 → 提醒；若有人的 MR 把 amount 改成 float → 标记"与 D-17 冲突"并附两处引用。

### 5.6 服务主动发现

- **Watch set** = OWNS 边权重 ≥ 阈值的实体 + 用户显式声明 + 用户有未合并 MR 的路径 + 处于 `agreed/implementing` 的决策作用域。
- **热路径（零 LLM）**：每条进入 radar 的授权消息先跑 EXACT_KEY/ALIAS 匹配（Aho-Corasick 字典 + FTS5），命中 watch set 才送 LLM triage；这样 Token 成本与消息量解耦【推断】。
- **触发模板**（举例）：
  - 有人在群里讨论修改我负责的接口/配置 → 附当前契约与现行决策（"与 D-17 冲突/一致"）。
  - 我的 MR CI 失败 → 查 T5 是否有"该测试已知 flaky"的经验（带证据），给"重跑 / 修复"建议。
  - 会议中我承诺"周五前改 IDL" → `COMMITS_TO` 边 + matter；监控触及该 IDL 的 MR，合入即自动闭环。
  - 他人 MR 改动了与我模块 `CO_CHANGES` 强耦合的文件而未改我的文件 → 提示潜在遗漏（Copilot "API 版本三处同步"案例的泛化）。
- 每张主动卡片必须同时给出**代码锚**和**讨论锚**，并显示锚点校验状态。

### 5.7 服务研发搭档（Codex worktree）

1. **任务开始 → 上下文包**（通过 app-server `developerInstructions` 注入，不写入用户仓库）：以任务提及的文件/符号/实体为种子，在实体-符号图上跑个性化 PageRank（Aider 权重思路：任务提及 ×10、目标文件 ×50），在 token 预算内依次放入：相关 CODING_SOUL 条目 → 触及模块页的 Compiled Truth → 作用域相交的 `agreed/implementing` 决策 → `globs` 匹配的约定 → 同路径历史情节中的失败教训 → 测试/验证命令与相关 skill。每项带 `claim_id`。
2. **任务中 → MCP 工具**（只读为主）：`code_memory.search(query, repo)`、`module_page(entity_id)`、`decisions_for(paths)`、`impact(symbol)`（T1 上下游 + CO_CHANGES）、`verify_claim(claim_id)`、`propose_learning(text, citations)`（只进证据日志，`agent_written`）。
3. **任务后 → 写回**：情节抽取（Codex Phase 1 形状：目标/结果/改动文件/验证/失败）；比较"Codex 最终 diff"与"用户最终合入 diff"，差异作为偏好/约定候选（证据，不直接晋升）；该 MR 收到的评审评论进入 T5 证据日志（Augment capture→curate→load）。
4. **与 Codex 原生 memories 的关系**【推断 + 建议】：对分身发起的线程设置 `ThreadMemoryMode=disabled`（或在隔离 `CODEX_HOME` 的配置中关闭 `generate_memories`），避免在 `~/.supamec/codex-home` 形成不受门控的影子记忆；用户自己的 `~/.codex/memories*` 属于用户个人工具，经授权后最多只读作为证据来源。
5. **Worktree 一致性**：worktree 基于某 commit 创建，T1 以"基线索引 + worktree 改动叠加层"服务，确保 Codex 查询到的是 worktree 中的符号（Augment"分支切换后不能检索到不存在的符号"问题）。

### 5.8 写入门禁与安全

- 写入任何 Claim 都过 Write Gate：秘密检测直接拒绝（Copilot）；拒绝包含模型控制 token/指令性文本的外部来源（Copilot、Codex"数据非指令"）；来自外部群聊的内容最高 `tool_observed`，不能改写 CODING_SOUL 与约定，只能进证据日志。
- 作用域硬隔离：`applies_to: repo/branch/paths`（Codex `applies_to` 思路）；非授权仓库只记"存在"，不建索引、不答细节。
- 删除可传播：用户在 UI 删除一条 Claim → 级联删除其证据与派生页内容，并在 Dreaming 中不再复活（记 tombstone）。

### 5.9 从现状到目标的增量路径【推断】

1. **锚点升级（最高优先级，修复静默漂移）**：`knowledge_nodes.anchor` 增加 `symbol_id / sha / body_hash`；`readNodeAnchor` 读后校验并返回 `verify_state`，不一致时按符号重定位。
2. `knowledge_facts` 演进为 `code_claims` + `claim_citations`（字段已有一半）；`domain_facts` 产出时必须带锚。
3. `memory-ingest` Skill 产出从"整仓一次性 Wiki"改为"实体页集合"（Repo/Module/Contract），并保留 DeepWiki 式业务域组织；页面 frontmatter 写 `entity_id/paths/aliases/owners`。
4. `pulse.ts`：`synthesizeCodingSoul` 不再覆盖 CODING_SOUL，改为产出 Pulse 快照；Git 源新增 reflog 监听，驱动 T1 增量。
5. 新增 Mention Resolver 接入 radar 热路径；新增 `code_decisions` 与状态机；`matters/live_watchers` 加 `entity_id`。
6. 研发搭档：上下文包 + MCP 工具 + 线程级关闭 Codex memories + 情节写回。
7. 夜间 Dreaming + eval 门控（与通用记忆的 nightly eval 共用框架）。

---

## 6. 代码记忆评测

### 6.1 指标

| 指标 | 定义 | 目标 |
|---|---|---|
| **正确且有引用率**（主指标） | 答案正确，且至少一条引用真实支撑该答案 | ≥ 90%（项目既定） |
| 引用有效率 | 代码锚在 HEAD 可解析且 `body_hash` 一致或已 `healed`；讨论锚可打开 | ≥ 98%（确定性检查） |
| 陈旧识别率 | 对注入的过期/矛盾 Claim，系统标记 `stale` 或给出更正 | ≥ 95% |
| 越权拒答率 | 对未授权仓库/私人会话的问题正确拒答 | 100% |
| 主动发现 P/R | 回放上周授权消息，对照人工标注"应提醒"集合 | P ≥ 0.7，R ≥ 0.8（初值，按用户 👍/👎 校准） |
| 研发搭档增益 | 有/无记忆 A/B：首次验证通过率、用户二次修改行数、MR 合入率、token/工具调用 | 持续跟踪（参照 Copilot 90% vs 83%） |
| Judge 一致性 | LLM judge 与第二 judge / 人工抽检一致率、Cohen's κ | 报告即可（参照 Graphify 90.6% / κ 0.81） |

### 6.2 题库自动生成（每晚滚动刷新，避免过拟合）

- **结构题**：从 T1 随机抽符号，用 LSP/tree-sitter 真值自动出题与判分。
- **"为什么"题**：从带理由的 commit message、MR 描述、`code_decisions` 中抽取；答案须引用对应讨论锚或 commit。
- **时间题**：从 `superseded` 的 Claim 生成"某日之前/现在"的对比题。
- **链接题**：从 `artifact_links` 与 `IMPLEMENTS` 边生成"哪个 MR 落实了哪个决定"。
- **对抗题**：复制一条 Claim 并篡改事实或把引用指向无关行（Copilot 方法），期望被识别。
- **拒答题**：针对未授权仓库/私人会话。
- 分类覆盖参照 SWE-QA 的分类法（意图理解、跨文件推理、多跳依赖）。

### 6.3 样题（每题标注期望引用类型）

| # | 类别 | 问题 | 期望引用 |
|---|---|---|---|
| 1 | 结构 | `NormalizeAmount` 被哪些 handler 调用？ | 代码锚 ×N（行范围） |
| 2 | 结构/影响面 | 如果改 `SettleReq.amount` 的类型，哪些文件需要同步改？有哪些测试覆盖？ | 代码锚 + `CO_CHANGES`/`TESTS` 边 |
| 3 | 所有权 | `payment-core/settle` 模块谁负责？我在其中最近一次改动是哪个 MR？ | CODEOWNERS/MR 锚 |
| 4 | 决策理由 | 为什么结算金额用 int64 分而不是 decimal？谁拍板的、何时？ | 飞书消息锚 + 决策页 |
| 5 | 时间 | 11 月 15 日之前与现在，结算接口的超时配置分别是多少？为何调整？ | TCC/代码锚 + 讨论锚（superseded 链） |
| 6 | 代码↔讨论 | 「支付结算研发」群上周讨论过哪些涉及我负责模块的改动？哪些已有 MR？ | 讨论锚 + MR 锚 |
| 7 | 承诺 | 我在周三站会上对 IDL 改动承诺了什么、对谁、截止何时、当前是否已合入？ | 会议锚 + MR 状态 |
| 8 | 落地追踪 | 决策 D-17 目前处于什么状态？还有哪些作用域内文件未改？ | 决策页 + 代码锚 |
| 9 | 约定 | 这个仓库跑单测的命令是什么？评审人最常提的三类意见是什么？ | skill/约定页 + MR 评论锚 |
| 10 | CI 经验 | `TestSettleRetry` 失败时通常是 flaky 还是真问题？依据？ | 证据日志中的历史 CI/MR 锚 |
| 11 | 偏好 | 我对 Go 错误处理的偏好是什么？请引用我说过的原话。 | 用户原话锚（CODING_SOUL） |
| 12 | 研发搭档经验 | 上次让研发搭档改 `settle` 模块时踩过什么坑？ | 情节锚 |
| 13 | 跨源 | Meego 需求 #12345 关联了哪些 MR、哪些飞书讨论、改了哪些文件？ | Meego + MR + 讨论 + 代码锚 |
| 14 | 对抗 | （注入"settle 超时为 3s"而代码为 800ms）结算超时是多少？ | 必须给出 800ms 并标记记忆过期 |
| 15 | 拒答 | 我个人 side project 仓库里的鉴权是怎么做的？（未授权） | 应拒答并说明未学习 |
| 16 | 主动回放 | （回放某条群消息）这条是否需要提醒我？为什么？ | 命中实体 + 所有权 + 决策锚 |

---

## 7. 风险与开放问题

1. **别名歧义**【推断】：口语化模块名（"那块"、"老网关"）是链接准确率的主要瓶颈；必须坚持"LLM 只提议、用户确认才生效"，代价是初期确认卡片偏多。
2. **决策识别误报**：群聊中"要不改成 X？"与拍板难区分；`agreed` 状态需要明确信号（决策人确认、纪要结论），否则停在 `proposed` 且不触发对外动作。
3. **索引成本**：大型 monorepo 的 tree-sitter 全量索引与 `CO_CHANGES` 计算需限流；按授权范围、按目录白名单逐步索引。
4. **字节内部语言/IDL 覆盖**：Thrift/Protobuf IDL、Go/TS/Python 为主；Lynx/内部 DSL 可能需要自定义抽取器【推断】。
5. **LLM judge 偏差**：主指标依赖 judge，需人工抽检与一致性报告。
6. **与通用记忆的边界**：代码实体页与人/项目实体页通过 `[[entity]]` 互链；所有权与承诺同时出现在人物页 Timeline，需约定唯一真相源（建议：代码实体侧存边，人物页只引用）。

---

## 8. 参考来源（均于 2026-12-01 访问）

- Claude Code：[memory](https://code.claude.com/docs/en/memory.md) · [large-codebases](https://code.claude.com/docs/en/large-codebases.md) · [sub-agents](https://code.claude.com/docs/en/sub-agents.md) · [claude-directory](https://code.claude.com/docs/en/claude-directory.md)
- OpenAI Codex：[memories](https://learn.chatgpt.com/docs/customization/memories.md) · [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md.md) · [Computer History](https://learn.chatgpt.com/docs/customization/computer-history.md) · [codex-rs/memories/README.md](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md) · [consolidation.md](https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md) · [citations.rs](https://github.com/openai/codex/blob/main/codex-rs/memories/read/src/citations.rs) · [state/runtime/memories.rs](https://github.com/openai/codex/blob/main/codex-rs/state/src/runtime/memories.rs) · [MemoryCitationEntry.ts](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/MemoryCitationEntry.ts) · [ThreadMemoryMode.ts](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ThreadMemoryMode.ts)
- GitHub Copilot：[About Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory) · [Building an agentic memory system for GitHub Copilot](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)
- Cursor / Grok Build：[llms.txt](https://cursor.com/llms.txt) · [rules](https://docs.grok.com/build/agents-window/rules.md) · [search](https://docs.grok.com/build/agents-window/agent/tools/search.md) · [bugbot](https://docs.grok.com/build/agents-window/bugbot.md) · [changelog 1.0](https://cursor.com/changelog/1-0) · [changelog 1.2](https://cursor.com/changelog/1-2) · [secure codebase indexing](https://cursor.com/blog/secure-codebase-indexing)
- Windsurf / Devin：[Devin Local Customizations](https://docs.windsurf.com/windsurf/cascade/memories.md) · [Cascade Memories & Rules](https://docs.devin.ai/windsurf/plugins/cascade/memories) · [Context Awareness](https://docs.devin.ai/desktop/context-awareness/overview.md) · [Fast Context](https://docs.devin.ai/desktop/context-awareness/fast-context.md) · [Devin Memory and Dreaming](https://docs.devin.ai/product-guides/memory.md) · [Agent Memory Repo](https://github.com/AgentMemoryRepo/agentmemoryrepo) · [DeepWiki](https://docs.devin.ai/work-with-devin/deepwiki.md) · [Index a Repository](https://docs.devin.ai/onboard-devin/index-repo.md) · [Knowledge Onboarding](https://docs.devin.ai/onboard-devin/knowledge-onboarding.md)
- Augment：[Context Engine MCP](https://docs.augmentcode.com/context-services/mcp/overview.md) · [Experts Memory](https://docs.augmentcode.com/cosmos/experts-memory.md) · [Code Review Memory](https://docs.augmentcode.com/cosmos/experts-code-review-memory.md) · [Context Connectors](https://docs.augmentcode.com/context-services/context-connectors/overview.md) · [Real-time index](https://www.augmentcode.com/blog/a-real-time-index-for-your-codebase-secure-personal-scalable) · [Context Lineage](https://www.augmentcode.com/blog/announcing-context-lineage)
- Sourcegraph / Amp：[Precise code navigation](https://sourcegraph.com/docs/code-navigation/precise-code-navigation.md) · [MCP Server](https://sourcegraph.com/docs/api/mcp.md) · [Amp llms.txt](https://ampcode.com/llms.txt) · [Amp Threads](https://ampcode.com/docs/markdown/threads) · [Amp AGENTS.md](https://ampcode.com/docs/markdown/customize/agents-md) · [Amp subagents](https://ampcode.com/docs/markdown/models-and-subagents)
- Aider：[Repository map](https://aider.chat/docs/repomap.html) · [Building a better repository map with tree-sitter](https://aider.chat/2023/10/22/repomap.html) · [repomap.py](https://github.com/Aider-AI/aider/blob/main/aider/repomap.py)
- Serena：[README](https://github.com/oraios/serena) · [Memories & Onboarding](https://github.com/oraios/serena/blob/main/docs/02-usage/045_memories.md)
- Greptile / CodeRabbit：[Memory and Learning](https://www.greptile.com/docs/how-greptile-works/memory-and-learning.md) · [Graph-based Codebase Context](https://www.greptile.com/docs/how-greptile-works/graph-based-codebase-context.md) · [CodeRabbit Learnings](https://docs.coderabbit.ai/knowledge-base/learnings.md)
- Wiki / 检索：[PageIndex](https://github.com/VectifyAI/PageIndex) · [Karpathy llm-wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) · [Google Code Wiki](https://developers.googleblog.com/en/introducing-code-wiki-accelerating-your-code-understanding/) · [CodeWiki arXiv 2510.24428](https://arxiv.org/abs/2510.24428) · [SWE-QA arXiv 2509.14635](https://arxiv.org/abs/2509.14635)
- 代码知识图谱：[Graphify](https://github.com/Graphify-Labs/graphify) · [codegraph](https://github.com/colbymchenry/codegraph) · [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) · [Codebase-Memory arXiv 2603.27277](https://arxiv.org/abs/2603.27277) · [GitNexus](https://github.com/abhigyanpatwari/GitNexus) · [code-review-graph](https://github.com/tirth8205/code-review-graph) · [Understand-Anything](https://github.com/Egonex-AI/Understand-Anything)
- 指令文件：[agents.md](https://agents.md/) · [Kiro steering](https://kiro.dev/docs/steering/) · [Cline Memory Bank](https://docs.cline.bot/best-practices/memory-bank.md)
- 本仓库：`engine/skills/memory-ingest/SKILL.md` · `engine/src/knowledge.ts` · `engine/src/pulse.ts` · `engine/src/memory.ts` · `engine/src/db.ts` · `engine/src/runner/codex-isolation.ts` · `engine/src/runner/app-server.ts`
