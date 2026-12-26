# 决策学习与离线对照

> 状态：冻结的研究存档（见 [FROZEN.md](FROZEN.md)）。产品内的学习走 `core/learning/`，只从经过验证的结果学习。

[跨任务实测](https://github.com/junjamrk/supamec/blob/e1e47ab04c3ad7ec995ff4343117b9fb3159ee58/docs/VERIFIED-TRANSFER.md)单列了真实仓库、公开会议日程、无记忆与相似度检索对照。以下历史数据衡量的是决策选择，不能与迁移实验合并计算。

2026-12-15 的本地试验验证了跨批次保存、选策略、实际应用和独立回读。统计结论为 **证据不足**。两项任务各有 18 个留出样例，每个分组仅 3 个工作流簇。题目来自可重放的合成项目约定。不能据此判断真实项目长期收益、开放式编程水平或完整社区智能体的排名。

## 如何接入

应用内的派工策略另见[本地工作流](https://github.com/junjamrk/supamec/blob/0345dd7c775710df082edd87e1b9a1e49f59ca10/docs/LOCAL-WORKFLOWS.md)。其中自动批次回归验证实际执行路线，真实小模型测试验证能否产出合格副本。两组数据均未计入下方独立留出实验。

依赖 Core Store 的 054 迁移。入口在 [EvolutionService](../core/knowledge/evolution/service.ts) 的 `decisions`，仅供可信宿主使用。应用提供当前可选动作、有限分类特征及原有决策。宿主在动作执行后读取独立证据。无须接入 IM。

```ts
const loop = evolutionService.decisions
const scope = {owner, scopeKey: 'app:release-review:v1'}
const batchId = loop.currentBatch(scope) ?? crypto.randomUUID()
const key = {...scope, batchId, taskId}
const recommendation = loop.decide({
  ...key, features: {lane: 'canary', signal: 'unstable'},
  fallback: 'review', allowed: ['review', 'defer'],
})
// 宿主仍须检查授权、运行既有动作，再用另一条读路径核对实际结果。
const receipt = await runAndReadBack(recommendation.decision)
loop.feedback({...key, executorId: 'review-app', verifierId: 'acceptance-tests',
  evidence: {
    kind: 'independent_read_back', taskId,
    reference: receipt.reference, version: receipt.version,
    actualDecision: receipt.actual, expectedDecision: receipt.expected,
    passed: receipt.passed,
  },
})
// 每个批次的任务全部核验后调用一次。
const next = await loop.advance({...scope, batchId})
```

- `owner`、`scopeKey`、各 ID、回读引用和版本是 1 至 512 字符的非空字符串。作用域按应用、安装和授权版本隔离，禁用全局作用域。一个作用域同时只有一个开放批次。任务 ID 与结果的「引用、版本」组合均不可重复。
- 每个任务可有 1 至 16 个特征、1 至 32 个允许值。键、标签、决策符合 `[A-Za-z0-9_-]{1,64}`，保留 `decision` 作为输出字段。只传非敏感分类值。数据库保存这些字段和证据，原始私聊或大段生成文本不应写入。
- `decide` 将输入、规则和动作冻结。缺少匹配规则或规则动作超出允许集合时，返回原有 `fallback`。代码不会自动授予写权限。回读的任务和动作必须与冻结记录一致，预期动作由独立验收产生，不能将发送成功当成任务达标。宿主负责验证身份和实际读取工件，ID 只能校验一致性，无法证明外部身份。缺证据时批次保持开放，继续补齐回读。
- 第一批根据已核验的预期动作，为每个输入字段生成独立候选。一个类别至少有两条一致观测才可提议。最近 256 条旧任务和当前批次用于生成下轮候选。第二批只评估此前冻结的候选，要求至少 3 次匹配、至少修复 1 次错误、零候选误判和零已正确任务回退。胜者还须通过现有回归检查才可进入试用。候选影子预测不计采纳。特征比较限于单字段映射，未覆盖多字段组合和自由文本推理。
- 下一批真正应用后，独立核验才计入规则采纳。沿用既有至少 3 次、正确率至少 80% 的晋升条件。连续两次失败触发停用，用户锁定的规则除外。应用策略不注入一般对话。用 `loop.inspect(scope)` 查看版本、候选、得分和已选规则。没有开放批次时，`loop.rollback({...scope,reason:'owner request'})` 停用本次选择并恢复前一可用版本或应用默认动作。保留最近 16 个前序选择。动作本身的撤销由宿主处理。

## 本地复现

需要支持 TypeScript 的 Node 24、Python 与 llama-cpp-python。带 E 时还需要一份可信的本地 Hermes Agent 源码和 NumPy。运行目录必须为新路径。命令只使用本机模型、独立 SQLite 库和生成的测试工件。

```bash
export SUPAMEC_EVAL_PYTHON=/path/to/python
node scripts/rsi-trial.mjs /path/to/model.gguf /tmp/rsi-new /path/to/hermes-agent
node core/tools/eval/rsi-compare.ts /tmp/rsi-new/code.json
node core/tools/eval/rsi-compare.ts /tmp/rsi-new/ledger.json
node --test core/test/decision-loop.test.ts core/test/evolution-outcomes.test.ts core/test/rsi-compare.test.ts
```

省略最后的 Hermes 路径时只跑 A 至 D，外部比较为 null。传入后插件加载或回读失败会终止试验。输出包括模型响应和用量 `trace.json`、各批决策 `history.json`、执行结果 `receipts.json`、逐题检索内容、每组数据库、补丁与分项报告 `results.json`。评分器退出码 0 表示满足设定目标，1 表示未达标或证据不足，2 表示输入不合法。评分器独立运行时，需使用可信验收流水线生成的记录。

## 试验设置

[运行器](../scripts/rsi-trial.mjs) 采用同一个本机 Qwen 3B 模型、温度 0、种子 42 和每题最多 1024 个 token 的预算。GGUF SHA-256 为 `626b4a6678b86442240e33df819e00132d3ba7dddfe1cdc4fbb18e0a9615c62d`。每个领域先用 6 条拟合，9 条验证，9 条实际应用。随后冻结训练结果，在重开数据库后测 6 条同类、6 条新写法和 6 条旧任务。留出题执行后只记录结果，不喂回学习器。总计 276 次推理。

| 组别 | 对照方式 |
|---|---|
| A | 只给当前请求和工具说明 |
| B | 加入工作流事实 |
| C | 同 B，固定从界面标志 flag 学习 |
| D | 同 B，根据下一批独立结果在 flag 和 workflow 的候选之间选择 |
| E | 同 B，另用 Hermes Holographic MemoryStore 写入 24 条相同历史验收记录，重开后由 FactRetriever 逐题检索前 4 条 |

E 运行本机 Hermes Agent 版本 `551e5af50dc6597069e57af047213f61e40246d6` 的[记忆插件](../scripts/rsi-hermes.py)，使用独立空配置，向量项权重 0.3。对照覆盖这个具体插件的检索加同一解题模型。试验没有运行 Hermes 的完整规划器、工具链或其他记忆服务。

编码题从三种受控 JavaScript 补丁选择一项，涉及去重、排序或保序。将补丁写入文件后重新加载，在带重复键和乱序键的夹具上执行独立断言。台账题通过 UnifiedLoopLedger 写入三类待办，再从第二个只读 SQLite 连接查回结果。新写法沿用相同工作流约定，未检验迁移到全新行业。训练和测试按时间隔离，词面变体在同一测试分组内合并到同一工作流簇。不同分组间仍共用工作流语义，不应合并计算独立样本量。

## 首次完整运行结果

下表给出成功数。同类、新写法、旧题各 6 条。成本是本地模型实测 token 数，C、D 含训练推理摊销，未折算插件检索、磁盘或 CPU 成本。

| 任务 | 组别 | 同类 | 新写法 | 旧题 | 合计 /18 | token |
|---|---|---:|---:|---:|---:|---:|
| 补丁 | A | 1 | 1 | 4 | 6 | 1035 |
| 补丁 | B | 2 | 4 | 4 | 10 | 1523 |
| 补丁 | C | 2 | 4 | 4 | 10 | 3467 |
| 补丁 | D | 6 | 6 | 4 | 16 | 3467 |
| 补丁 | E | 5 | 5 | 4 | 14 | 2290 |
| 台账 | A | 4 | 2 | 6 | 12 | 1121 |
| 台账 | B | 4 | 3 | 6 | 13 | 1592 |
| 台账 | C | 4 | 4 | 6 | 14 | 3641 |
| 台账 | D | 6 | 6 | 6 | 18 | 3641 |
| 台账 | E | 4 | 2 | 6 | 12 | 2269 |

- C 相对 B，两项同类任务重复错误率均未改善。补丁新写法持平，台账新写法多对 1 题。编码的固定策略未取得配对胜出，继续回退到原模型。
- D 相对 C，补丁和台账新写法均多对 2 题，同类中再次选择旧错误动作的次数分别从 4 次、2 次降至 0。两类任务旧题均无单题回退，但所有组都错了两道旧补丁题。
- D 相对 E，本轮分别多对 2 和 6 题，同时消耗更多模型 token。D 能直接采用通过筛选的分类映射，E 将例子送入模型，因此结果同时受到策略执行方式影响。
- [评分器](../core/tools/eval/rsi-compare.ts) 对每个分组要求至少 30 个独立簇。每个分组实有 3 簇。D 相对 C 的新写法成功率变化均为 +33.3 个百分点，配对簇均值的边际 95% Hoeffding 区间均为 −100 至 +100 个百分点。重复执行同一批样例不增加独立样本。两个领域所有比较均为 `insufficient`。

在新的空输出目录完整复跑一次。两次的 276 条逐题模型响应和用量、Hermes 检索内容、执行动作及回读结果均一致。比较排除了时间戳、实测延迟和随机创建的内部规则 ID。复跑未计入独立样本。
