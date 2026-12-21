# 本地应用市场与观测协议

## 产品边界

SupaMec 可以只连接本地构建、设备或模拟账本。没有 IM 时，使用者依然拥有工作区、可配置的专家、任务记录和验收证据。人物、群聊、回复和对外发送都只在场景需要时加入。守护进程可显式设置 `"packs": { "enabled": [] }` 关闭默认场景包。市场应用按当前工作区的安装状态独立加载。

```text
外部生产者 → 回环 API 或专属 JSONL → observation.v1 → 归档和去重 → 感知 → 例程 → AgentSpec
IM 网关    → 授权会话   → Change          ↗                   ↓
                                                       独立结果与回读
                                                         ↓
                                              事项验收、反馈和效果评估
```

| 要接入的内容 | 建议的入口 | 权限边界 |
| --- | --- | --- |
| CI 摘要、设备信号、模拟账本 | 声明式本地应用 | 仅读自己的观测文件。可申请由 Core 的内置专家分析新增观测。 |
| 其他语言开发的生产者 | [事件协议与 Python 示例](LOCAL-APP-PROTOCOL.md) | 单安装凭据，仅发布、按事件读回执，不需要所有者令牌。 |
| 授权本地执行和自动验收 | [CI 沙箱修复与个人承诺台账](LOCAL-WORKFLOWS.md) | 仅主机提供的能力，可生成独立副本。 |
| 有分页、缺口或自定义数据源的集成 | 可信 ScenarioPack 的 [observationSource](../core/connectors/observation-source.ts) | 宿主分配安装身份、授权版本、档案范围和撤销方式。 |
| 原生消息、回复、群成员与身份 | [IM 适配器](../packs/im-ingress/index.ts) 或平台包 | 依据实际可见会话、成员和授权记录。 |
| 可执行插件、工具、外部动作 | 现有 [动态插件](../packs/scenario-loader.ts)、MCP、受控外发路径 | 独立审查信任、沙箱、授予的动作、幂等与回读。安装观测应用不会赋予这些权限。 |

## 用户如何安装和停用

1. 在 Mac 客户端打开「我 → 连接器 → 应用市场」。可搜索发行目录与本机 Core 状态目录下 `apps/catalog/*.json` 的应用。
2. 核对作者、版本、摘要、申请的权限、触发间隔和每位专家的任务。作者名由清单提供。已签名的候选包会显示公钥指纹，请从独立渠道确认指纹。未签名的本地文件也会明确标识。
3. 确认后立即启用。在「运行记录」中查看首次扫描时间、错误和最近一小时派发数。第一次读取仅建立基线，之后的新观测才触发工作。模型处理依赖用户配置与数据敏感级别。复制应用详情中的专属文件路径供生产者写入。
4. 停用立即停止读取新输入，已派出的工作可能继续结束。重新启用和升级直接生效，停用期间的记录仅建立基线。升级保持原来的启停状态。同一应用更新时保留观测文件，移除后重装使用新的文件和安装 ID。停用和移除都保留历史数据。

**范围**　当前是单机、单个守护进程管理的应用目录。生产者由使用者另行运行。支持通过命令行签名、本地发布、从指定 HTTPS 位置同步和回滚候选包。见[发布与沙箱](APP-DISTRIBUTION.md)。未提供托管商店、支付或第三方代码自动执行。应用不能指定可执行入口、外部 URL、系统路径、交易账号、数据库权限或任意工具。

## 信任与执行权限

场景包使用同一份 [清单与校验规则](../core/extensions/scenario-manifest.ts)。开发时可从 [SDK](../core/sdk/index.ts) 引入 `scenarioManifestSchema` 与 `ScenarioManifest`。安装只认可本次批准的清单摘要。市场出现更新后，正在运行的界面、权限和任务保持原版本，直到批准更新。

| 等级 | 宿主授予的范围 |
|---|---|
| `data` | 读取独立的观测日志，按声明触发无工具的专家。四个内置目录应用属于此类。 |
| `declarative` | 可声明由宿主单独授权的 MCP 进程。宿主核对绝对路径、完整参数、沙箱和允许的域名。目录安装不授予 MCP 权限。 |
| `sandboxed-ui` | 使用 `ui://<id>/index.html`，通过 MCP Apps 读取本会话、提交清单声明的模拟动作。确认窗口由宿主呈现。 |
| `trusted-worker` | 运行内置工作进程，或按宿主授信标识或公钥和摘要加载工作进程。每项权限仍需宿主授予。 |

工作进程与 MCP 包的入口清单名为 `scenario.json`。动态安装的目录名与场景 ID 相同。修改签名、权限、入口或内容后，须重新核对完整性和授权。参见[加载器](../packs/scenario-loader.ts)和[签名校验](../packs/scenario-loader-security.ts)。

## 开发者如何发行一个新场景

将一份 UTF-8 JSON 清单保存为 `<stateDir>/apps/catalog/kiln.json`，再刷新市场。应用 ID 与文件名需相同，不能覆盖发行目录中的同名应用。新增应用无需编辑 Core 或内置场景包列表。

```json
{
  "protocol": "supamec.scenario.v1",
  "id": "kiln",
  "name": "窑炉温度",
  "author": "工坊",
  "version": "1.0.0",
  "description": "根据授权的温度观测记录提示读数异常。",
  "trust": "data",
  "sources": {
    "reads": [], "brings": [],
    "observation": { "protocol": "observation.v1", "pollIntervalMs": 30000 }
  },
  "sessions": [{ "kind": "app", "unit": "per-installation", "surface": "builtin:feed" }],
  "tools": { "mcp": [] },
  "actions": [], "automations": [], "skills": [],
  "assistants": [
    { "id": "inspect", "name": "温度复核", "task": "核对读数与上限，只报告异常和缺失字段。" }
  ]
}
```

用空数组 `assistants: []` 可以只做观测。每个应用最多声明四个不同 ID 的专家，轮询间隔为 10 秒到 24 小时。协议由 [catalogScenarioSchema](../core/extensions/scenario-manifest.ts) 校验，权限由宿主推导。应用清单映射到现有 ScenarioPack，专家映射到 AgentSpec。宿主固定了内置运行时、禁用工具、无共享记忆、严格发送模式和单轮预算。隔离专家的运行轨迹不进入工作记忆整理。

### 给安装的场景安排定时任务

要让上面的应用单独定时运行，把 `trust` 改为 `declarative`，将 `automations` 的值替换为下面的数组。也可用于 `sandboxed-ui`。应用安装提示会列出任务、执行助手、时间表达式与时区。

```json
[
  {
    "id": "daily",
    "title": "窑炉日报",
    "by": "inspect",
    "when": { "kind": "cron", "scheduleExpr": "30 17 * * 1-5", "timeZone": "Asia/Singapore" },
    "origin": "pack",
    "instructions": "只总结本次任务中有依据的异常，没有新证据时保持静默。",
    "runsIn": { "kind": "new" },
    "resultsTo": { "session": true, "briefing": true },
    "silentWhenIdle": true
  }
]
```

任务只能使用同一份清单已经声明的助手。每轮在新上下文里运行，不加载其他会话、工具或共享记忆，不向聊天发送。要按单条观测调用助手，用上面的观测触发器。结果可以进入应用自己的会话以及下一期幕僚简报。两个去向都关闭时只保留运行记录。每个任务有稳定的 ID，负责人可以暂停、恢复或手动运行一次。暂停期间手动运行不会重新启用定时器。停用应用会暂停任务并撤销执行权限。重新启用同一版本后保留之前的暂停状态。

### 生产者提交数据

应用启用且首次同步完成后，将下一条观测以单行 JSON 追加到获准的文件。以下命令使用独立变量 `APP_JOURNAL` 指代界面中复制的路径。

```sh
node --input-type=module -e '
  const at = new Date().toISOString()
  console.log(JSON.stringify({
    subject: "kiln-3", revision: at, observedAt: at, title: "三号窑",
    fields: { celsius: 710, limit: 680 }
  }))
' >> "$APP_JOURNAL"
```

| 字段 | 语义 |
| --- | --- |
| `subject` | 安装范围内稳定的业务对象，例如构建编号、设备或账本。 |
| `revision` | 此对象的观测版本。相同版本重复投递不会重复派工。修订内容必须使用新版本。 |
| `observedAt` | 这份数据可被观测的时刻，用含时区的 ISO 时间，推荐 UTC 毫秒。避免把未来结果当成早先决策依据。 |
| `title`、可选 `summary` | 简短的标题和说明。文本是待处理数据，不授予权限。 |
| `fields` | 最多 64 个平铺字段，值为有限数字、布尔值或短字符串。传给应用专家的观测正文上限 16 KiB。 |

文件采用 UTF-8，每条记录以换行结束。当前读取上限为 16 MiB，只接受普通文件，拒绝最终路径为符号链接的文件。该模式面向有界的本地快照。生产者需要保留尚未被读取的记录。上游漏采、断网或文件轮换均可能导致缺口。需要完整性保证时，应实现可分页范围回读和显式缺口报告。

### 宿主约定

- `GET /api/apps` 返回目录与当前安装状态，包含 `catalogDir`、清单摘要、授权项、运行状态、重启提示和专属观测文件路径。
- `POST /api/apps/{id}/{install|update|enable|disable|uninstall}` 接收 `{"digest":"已审核的摘要"}`。仅允许所有者令牌。请求与目录不一致时返回 409，请刷新并复核。状态分为已安装、已启用、已挂载，已挂载不保证生产者在线。
- 宿主保留已批准的清单快照。目录文件更新或消失不会自动替换正在使用的授权。版本变更后，上一版托管的例程和预设由既有场景包生命周期停用。
- 输入按来源、租户、安装、对象和版本去重。观测由独立的 [ObservationRunner](../core/connectors/observation-runner.ts) 同步，单独存放在 `app_observations`，投影为 `artifact / signal / updated`。对象和事件只使用实体引用，无需消息、联系人或会话记录。
- 每个匹配的例程都有独立投递记录和来源引用。不同专家可以复核同一事件。完成执行、报告事项已完成、外部动作已生效、学习规则获得有效反馈是不同状态。观测应用无外部动作能力。
- 有网络传输或自定义索引需求的受信任场景包可通过 SDK 实现 `read({ from, to, page })`，返回 `{items, gaps, next?}`。时间窗口包含两端，必须推进分页游标。撤销后停止回读。观察结果不得声明自动核销、动作或接收者。

## 复核、记忆和多人任务

[CI 失败分诊](../apps/catalog/ci-triage.json)覆盖了这些可选字段。原有 v1 清单没有这些字段时，解析后保持原摘要。先安装应用，再向显示的文件追加以下结构的观测。时间必须换成当前的观测时间，修订号每次更新。

```json
{"subject":"repo-a","revision":"build-52","observedAt":"2026-12-15T08:00:00Z","title":"CI 单元测试","fields":{"failed":true,"category":"flaky"}}
```

| 字段 | 宿主执行的约束 |
| --- | --- |
| `assistants[].when` | 按一个观测字段与声明的常量做严格相等比较。缺失或不等则跳过，本次依赖它的任务也会跳过。 |
| `assistants[].after` | 仅能引用清单中排在前面的不同专家。无依赖者同批派发。依赖者等待运行与会话匹配的结果，收到的上游正文仍视为不可信数据。 |
| `memory.recent` | 由所有者授权，取同一所有者、来源、安装、清单版本和对象下时间更早的 1 至 8 条观测。只有验收通过的历史结果可进入下次上下文。专家无法搜索其他记忆。 |
| `maxRunsPerHour` | 应用默认最多每小时 10 次专家派发，单轮、4096 token、60 秒。应用、全局或单例程额度不足时排队，复用已完成步骤。派工失败或回执异常会留下错误。 |
| `workflow.capability`、`assistants[].route`、`learning.autoBatchSize` | 受信任的主机能力在派工前选定路线，主机独立核验，达到样本门槛后自动评估。无法通过人工提交答案或提前闭批。 |
| `workflow.transfer` | 默认关闭。开启须批准 `history:verified`，允许同一安装和清单版本的不同任务复用宿主从验收结果提取的有限经验。与同对象近期历史 `history:subject` 分开。详见[长期记忆边界](VERIFIED-TRANSFER.md)。 |
| `acceptance` | 指定需要已执行的专家、外部回读字段与期望值。所有者在「运行记录」填写独立依据、版本和实际值。记录者须核实依据的真实性。只有应用输出、缺少结果、复用证据或旧授权均不能通过。 |
| `learning` | 以一个有界分类字段、允许的建议列表与回退选项生成建议。运行结束后冻结分类建议，独立复核需要给出正确选项。与验收条件矛盾的反馈会拒绝。通过下一批影子评估才可改变后续建议。不会据此自动发消息、重跑 CI 或执行交易。 |

所有者可在 Mac「运行记录」展开单项查看上下游输出。以上人工验收步骤适用于建议型应用。全部决策都验收后点击「评估本批」。达到门槛的规则从下一批起应用。闭批后可以填写原因回滚。每次使用、验收和回滚按安装授权单独保存。接口也支持本地集成测试。

- `GET /api/apps/{id}/activity` 返回正在执行的摘要、健康状态、最近 25 条记录、待处理的早期决策与当前学习批次。
- `POST /api/apps/{id}/review` 校验安装版本的 `digest`。提交 `{"operation":"verify","digest":"…","eventId":"…","reference":"ci-report-52","version":"1","fields":{"recommendationMatched":false},"expectedDecision":"review"}`。这表示实际应当复查，且与此前建议不同。未启用学习时省略 `expectedDecision`。
- 同一地址支持 `{"operation":"advance","digest":"…","batchId":"…"}` 评估已验收批次，及 `{"operation":"rollback","digest":"…","reason":"新流程已有不同要求"}` 回滚选用规则。所有写操作仅允许所有者令牌。
- 所有者可向同一地址提交 `{"operation":"forget","digest":"…","eventId":"…"}` 撤回该条经验。任务、证据和派工历史保留。清单摘要不匹配、经验不存在或已撤回时返回 409。

首次读取从 Unix 纪元至当前时间。后续扫描与上次检查点重叠 5 分钟。单轮最多 5 万条或 32 MiB，分页重复、同一对象同一修订内容冲突、缺页或范围越界均不推进检查点。重启会继续处理已归档的待处理记录。延迟超过扫描重叠范围的记录可能漏采。接入高吞吐来源应提供按可见时间分页的可信源，不能把此模式当作无限历史归档。实现参见 [ObservationRuntime](../core/extensions/observation-runtime.ts) 和[跨重启验收](../core/test/app-market.test.ts)。

## IM 关系与跨端事项

[IM 接入与跨端授权](IM-PROTOCOL.md)列出 Slack、Telegram、钉钉、微信 iLink 的多账号配置、在线读取方式、回放文件和外发限制。各端可选择只读。发送仍需逐笔批准。联系人归一只复用已核实的身份，读取私聊原文、判断为同一项责任和执行外部操作分别授权。

跨端日历改期需要可信宿主为两端提供当前授权及同一责任的版本凭据。仅处理本应用预留、无参会人的本地单次日历事件。独立回读成功才会关闭关联事项。真实 IM 联调需另行验收。

## 验收、学习和对照

见[本地 Qwen 与 Hermes 插件的两轮实测和复现步骤](RSI-TRIALS.md)。发送成功只证明投递。承诺、同标题和模型自评不能独自证明履约。可信宿主通过 `EvolutionService.recordVerifiedOutcome` 回传对应所有者、作用域、规则、任务、决策和证据版本，防止重复计分。自由文本规则需要独立业务裁判。

```sh
node core/tools/eval/rsi-compare.ts /absolute/path/trial.json
```

[评分器](../core/tools/eval/rsi-compare.ts)接受同一模型和预算下的配对任务。A 只给当前请求，B 加入事实，C 使用固定学习策略，D 使用自适应策略，E 为可选外部基线。在重复错误、新任务和旧任务上分别报告效果、任务簇数量、95% 区间和成本。默认每组至少 30 个独立任务簇。测试集需与训练集按时间和任务簇隔离。评分器不会自动运行其他方案，缺少 E 时无法声称领先外部方案。[输入示例](../core/test/rsi-compare.test.ts)

## 用 Bitcoin 验证扩展性

```sh
npm run showcase:bitcoin -- --continuous
```

连续模式使用虚拟时钟，按半小时逐期追加 336 条新观测。每期只能读取截至当期的数据，经过对账、风险复核、独立回读后再追加下一期。结束时验证 672 个不同的运行 ID、336 个来源 ID 和零条 IM 事件。点击报告中的周期可展开两份运行回执。在合成数据上跑完全程仅说明应用链路可重放，不能代替七天真实在线运行。省略 `--continuous` 则验证以下快速导入流程。


```sh
npm run showcase:bitcoin
npm run showcase:bitcoin -- --output /existing/folder --market /path/to/market.json
npm run showcase:bitcoin -- --reference /path/to/closed-paper-snapshot.db
```

默认命令在临时目录生成独立的应用目录、私有 SQLite、两组模拟账本、JSON 报告和可离线打开的 `index.html`。不会修改用户正在运行的 Core、账户或原始账本。可选历史快照必须是已关闭且没有活动日志的 SQLite 文件。历史记录按原始版本与 V4 分开统计，覆盖不足时不补造缺失的数据。

- 这个演示已冻结（见 [FROZEN.md](FROZEN.md)），清单移到 `apps/archive/`，不再出现在内置市场。[同一套市场清单](../apps/archive/bitcoin-paper.json)声明模拟对账和风险复核两位专家。[回放宿主](../scripts/app-replay.mjs)从目录安装应用，重新读取安装快照，导入 335 条历史记录，在虚拟时钟下追加第 336 条作为新事件。它用临时 Ed25519 密钥检验清单，检查前两期记忆与两份同源运行回执，让风险员读取对账结果，并重新读取两个账本提交独立验收。最后调用市场接口停用应用。两位专家使用本地确定性程序，不调用在线模型。
- [模拟器](../apps/bitcoin-paper/simulation.ts)使用同一份 336 个半小时周期的合成输入或导入文件。每期需要决策时刻、价格、箱体、ATR、宏观、情绪、新闻、KOL 动作及时间和 30 组后续分钟的最低价、最高价与收盘价。后续分钟数据仅用于撮合与结算。T0 使用基础信号，T1 加入 KOL 信号和时效检查。权重和撮合细节是本示例的假设。
- 合规演示只在有开仓方向、无已有仓位、宏观条件未否决且 KOL 证据不合格时计数。先用两条记录建立候选，再检查后续记录。结果仅验证规则归因和账本核对。没有完成学习收益、真实稳定性或收益率验证。
- 如需在已安装的 Mac 应用里观察一条新汇总，完成首次同步后可执行 `node apps/bitcoin-paper/sample.mjs >> "$APP_JOURNAL"`。这个独立生产者只输出一条带合成标记的 JSON 记录。下一次轮询后，内置专家能看到摘要。完整账本仍留在独立回放中。

应用市场、适配器和示例均未接入交易接口，也没有创建定时交易或持续监控任务。
