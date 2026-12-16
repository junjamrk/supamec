# v2 个人账本内核 · P0

在仓库根目录使用 Node 24，直接运行 TypeScript。验证命令为

```sh
npm run core:typecheck
npm run core:test
```

## 用 SupaMec 查看一条合成私人提醒

让启动器将同一个临时 `SUPAMEC_CORE_TOKEN` 注入 Core 与 SupaMec 的进程环境。先在仓库根目录启动 Core，再将它输出的回环 URL 交给 SupaMec。`SUPAMEC_SOURCE` 指向本机 0.4.0 原工程，首次构建后直接使用生成的应用。以下示例使用固定端口，省略 `--port` 或指定 `--port 0` 可自动分配端口。

```sh
npm --silent run core:personal-fixture -- --port 8765
# 在另一个具有相同环境的终端，从仓库根目录启动客户端
cd clients/supamec-mac
bash host/build-host.sh "$SUPAMEC_SOURCE" ./build-host
"./build-host/SupaMec.app/Contents/MacOS/SupaMecCore" --core http://127.0.0.1:8765
```

示例通过 PersonalAgent 写入一份交接责任约定、本人关注和一条质检签字观测。Core 的私人收件箱会出现一条提醒，打开后可核对 Decision 的知识版本和证据引用。此模式固定使用合成账号 `fixture-engineer`，数据写入临时 SQLite。直接启动 `node core/tools/personal-fixture.ts --port 0` 时，父进程可读取 stdout 的单行 URL，在联测结束后向该子进程发送 SIGTERM。Ctrl-C 或 SIGTERM 会关闭监听并清理临时数据。

## 本人聊天请求

`npm run core:personal -- --config /absolute/path/to/personal.json` 读取既有个人配置。启用 `larkx` 后，可把下面的 `chatIntake` 加在配置顶层。每个房间归到一个项目，房间编号必须在同一账号的采集范围内。将占位端点、名称和房间换成实际获批值，密钥放在所指环境变量里。

```json
{
  "chatIntake": {
    "model": {
      "endpoint": "https://model.example.invalid/v1/chat/completions",
      "model": "approved-model-name",
      "firstParty": true,
      "tokenEnv": "SUPAMEC_CLASSIFY_TOKEN"
    },
    "rooms": [
      {"roomId": "300000", "project": "发布 A", "sensitivity": "unknown", "aliases": []}
    ]
  }
}
```

打开 SupaMec 的「事项账本」，从「需要我」进入聊天事项，点历史记录的「查看消息原文」。同一页显示本人承诺和明确交付。未知密级与 L4 会话只能发往已批准的一方路由。合成验收运行 `node --test core/test/chat-intake.test.ts`。

### 让项目约定触发聊天提醒

在 `chatIntake` 中加入可选的 `agreements`。每个已选项目最多配置一条约定，仓库路径、Git 引用、Markdown 标题、字段、可信 SSH 公钥和原文引用沿用审批与 MR 的协议。例中 `发布约定.md` 的「聊天跟进」一节包含 `- 提醒时限：48 小时`。请将样例公钥替换为实际授权的签名者。

```json
{
  "agreements": [{
    "project": "发布 A",
    "agreement": {
      "repository": "/absolute/path/to/project",
      "path": "发布约定.md",
      "refspec": "refs/heads/main",
      "ref": "project-handbook/chat-followup",
      "heading": "聊天跟进",
      "field": "提醒时限",
      "signers": ["ssh-ed25519 <项目签名者公钥>"]
    }
  }]
}
```

到期时 Core 重新读取原会话，已办结的请求保持安静。SupaMec 的「个人提醒 → 查看判断依据」可打开原话及所用知识版本。本人把 48 小时更正为 72 小时后，尚未投递的提醒会改期。运行 `node --test core/test/chat-watch.test.ts` 验证同一 SQLite 快照的四组实际投递。

### 在原会话中推迟或恢复提醒

在 SupaMec 的「事项账本 → 需要我」打开一条聊天请求，使用右栏「推迟提醒」选「1 小时」「明早 9:30」或「等这件事办结」。有本人发出的可核验追问时，菜单也会显示「等小林回复」一类带姓名的选项。选中后，事项进入「已推迟」，可在原右栏恢复或在五秒内撤销。选择等待回复时，对方须直接回答被选的那条消息。提醒里的回复证据可以打开原话，再返回判断依据。

项目约定和本人推迟独立生效。例如第 47 小时推迟到第 50 小时，其间把时限从 48 改为 72 小时，事项在第 50 小时回到待办，第 72 小时才收到私人提醒。仅启用聊天分类的会话可以操作账本。启用该项目的提醒约定后才会产生收件。迁移 021 保留原有业务事项、等待与回复证据。

运行 `node --test core/test/chat-actions.test.ts` 复验合成账号、真实 SQLite 重启、授权切换、回复撤回和实际收件。设置 `SUPAMEC_CHAT_ACTION_GALLERY` 为原生验收宿主的可执行文件、`SUPAMEC_CHAT_ACTION_PICTURES` 为截图目录，即可复现菜单与原文路径。设置 `SUPAMEC_CHAT_ACTION_REPORTS` 输出逐场景的收件计数。

### 从同一事项打开两个会话

在 `chatIntake.rooms` 中将私聊和群聊配置到同一项目。本人或原对话方把单条原请求转发到群里，群内有人引用这份转发跟进时，Core 会核验原消息和回复关系。在「事项账本」打开原请求，右栏按会话标明原文入口，Esc 返回原事项。来源不可复核时，依赖该来源的提醒延后查证。撤权后只能查看仍有权限的原文与关联。

运行 `node --test core/test/chat-cross-room.test.ts`，覆盖不同项目、明确转发、后续回复链、部分撤权、迁移与四组记忆对照。用 `SUPAMEC_CROSS_GALLERY` 指向验收宿主可执行文件，`SUPAMEC_CROSS_PICTURES` 指向截图目录，`SUPAMEC_CROSS_REPORTS` 指向验收数据目录即可复现。

### 在 SupaMec 看分时简报

从「事项账本」点顶栏「简报」。列表按期显示新增、升级、已了结以及本人关注。点事项看历史，点关注看判断、来源与知识版本，Esc 收起右栏。应用只展示目前还能核验的条目。

Core 按本机时区默认在 09:30、14:00、19:00 生成应用内简报。在个人 Core 配置顶层加入下面的字段可指定时区、时点及只进简报的项目。项目名应与已配置来源一致。修改配置后重启 Core。

```json
"briefing": {
  "timeZone": "Asia/Taipei",
  "times": ["09:30", "14:00", "19:00"],
  "watchProjects": ["研发项目"]
}
```

`times` 为空数组时关闭排程，`watchProjects` 中的项目保持静默。其他项目继续使用已有的个人提醒设置。首次启动开始积累差异，纯空窗只记录进度；关机跨过时点后采用最近的一个时点补算。只读接口为 `GET /api/briefings`，与账本使用同一个本人令牌。

## 目录与端口

| 入口 | 职责 |
| --- | --- |
| `domain.ts` | Ref 编解码、消息块、Change、Observation、义务与外发意图的类型和校验。 |
| `ports.ts` | `UserSessionConnector` 提供身份、会话、探测、实时流、回补、幂等写入、对账及撤销。可选的 `conversation` 和 `participant` 提供目录元数据。 |
| `ports.ts` | `Capability` 声明发现查询、周期、默认新鲜度与实体类型，提供只读的 `discover` 和 `get`。`ModelPort` 为本人聊天分类提供带用途、提示版本和密级的 HTTP／录制模型接口。 |
| `clock.ts` | `Clock` 提供当前时间和可取消的定时器。`SystemClock` 使用系统时间，`VirtualClock.advanceBy(ms)` 推进回放。 |
| `connectors/replay.ts` | 从 fixture 构造参考连接器，按事件时间投递。 |
| `storage/` | 单文件 SQLite 迁移、只追加 Archive 与FTS5 trigram 全文索引、观测日志与实体投影、义务历史和外发意图。Working 层驻留内存。 |
| `engine.ts`、`sources.ts`、`capabilities.ts` | 生命周期、流恢复与能力调度。 |
| `http.ts`、`api-schemas.ts` | 本地 HTTP/SSE 服务与可单独导入前端的 Zod 响应契约。 |
| `test/` | 可复用的 `runConnectorContract(name, factory)`、HTTP 黑盒测试以及手写合成数据。 |

## 启动与恢复

```ts
import { createEngine } from './core/engine.ts'
import { ReplayConnector } from './core/connectors/replay.ts'
import { VirtualClock } from './core/clock.ts'

const clock = new VirtualClock('2030-01-01T00:00:02Z')
const replay = new ReplayConnector('./core/test/fixtures/replay', clock)
const engine = createEngine({ connectors: { replay }, capabilities: [], clock, dbPath: 'ledger.sqlite', apiPort: 0 })
const url = await engine.start()
try { console.log(await (await fetch(url + '/api/conversations')).json()) }
finally { await engine.stop() }
```

连接器配置名用于定位持久游标。启动时暂存实时推送，按会话水位重叠回补一分钟，再顺序消费推送。变更 ID 去重，游标和水位随事务提交。
消息按时间和 ID 倒序。路径中的 Ref 或实体键需经 `encodeURIComponent` 编码。`before` 接受上一页的 `next` 或排除边界的 ISO 时间。
能力启动时执行首次发现。SWR 读取触发后台刷新，EXPIRED 读取等待复查。失败时保留最后查证时间和字段，`usable` 表示缓存窗口是否仍允许使用。
四组账本已就绪。P1 可用归一化事件和带 ID 的观测生成义务，通过义务、历史与意图存储接入状态机。

## 让私人 Watch 采用已选项目的文档约定

将 `gitProjectDocument` 返回的来源放入 `createEngine` 的 `personalWorker.documents`。下面的 `projectDecisionPublicKeys` 返回宿主为该项目配置的签名公钥，每项由算法和 Base64 公钥两部分组成。`canReadProject` 独立检查当前账号的读取权限。Core 首次启动读取绑定版本，默认每五分钟刷新，宿主收到来源更新也可以等待 `engine.personalInputs.refreshDocuments()`。

```ts
import { gitProjectDocument } from './knowledge/git-document.ts'

const agreement = gitProjectDocument({
  repository: selectedRepository, path: '发布约定.md', refspec: 'refs/heads/main',
  ref: 'release-handbook/发布约定.md', claimId: '发布 A/灰度观察期', project: '发布 A',
  subject: 'rollout-period', heading: '灰度观察', field: '观察期',
  canRead: () => canReadProject(owner, '发布 A'),
  decisionSigners: () => projectDecisionPublicKeys('发布 A'),
})
```

例如在 `## 灰度观察` 下写 `- 观察期：48 小时`。需要识别接件人等枚举时，可绑定 `choices: [{label:'值班同学', value:'duty-owner'}]`。来源限定为本地 Git 中的普通 UTF-8 文件，最大 1 MiB。首次选择以当前版本为准，随后沿首父历史补读，分支改写或读取失败保留原游标并交给宿主的 `onError`。本地工作区中的编辑要提交后才可被收取。

Core 对实际修改该文件的提交运行 `git verify-commit`，使用本次宿主公钥列表生成只含公钥的临时 allowed-signers 文件。移出已授权公钥会重新判定该版本的资格。已有独立版本核验服务的宿主也可提供 `authority(commit)` 适配器，按确切提交返回项目决策人、代写或未采信来源。[Git 的签名信任配置](https://git-scm.com/docs/git-config#Documentation/git-config.txt-gpgsshallowedSignersFile)

## 为私人能力提供历史查证

### 从飞书审批中心启动个人提醒

这条启动路径通过本机 `lark-cli` 轮询已选定义的本人审批待办。即使没有聊天消息也可以形成关注。配置中 `owner` 标识本机私人工作区，`appId` 和 `openId` 固定业务身份，可从所选 profile 的 `lark-cli whoami --as user` 核对。每个审批定义显式对应一个项目。以下各值为示例，两个目录须用本机的绝对路径。

```json
{
  "profile": "work",
  "tenant": "my-tenant",
  "owner": "my-workspace",
  "appId": "cli_example",
  "openId": "ou_example",
  "stateDirectory": "/absolute/path/to/private-core-state",
  "projects": [{
    "project": "发布 A",
    "definitions": ["YOUR_APPROVAL_DEFINITION"],
    "agreement": {
      "repository": "/absolute/path/to/project",
      "path": "审批约定.md",
      "refspec": "refs/heads/main",
      "ref": "项目手册/审批约定",
      "heading": "审批",
      "field": "提醒时限",
      "signers": ["ssh-ed25519 BASE64_PUBLIC_KEY"]
    }
  }]
}
```

本机 Git 文档在 `## 审批` 下写 `- 提醒时限：48 小时`，由配置中的项目决策人签名提交。Core 会在实例发起时间加上该时限时重新查证。系统默认每 15 分钟扫描本人待办，每 5 分钟检查约定。可选的 `discoveryIntervalMs` 控制业务扫描周期。本人在 SupaMec 更正时限会写入私人的知识修订。

```sh
npm run core:approvals -- --check-profile work
npm run core:approvals -- --config /absolute/path/to/approvals.json
```

启动器给 Core 与 SupaMec 传入同一 `SUPAMEC_CORE_TOKEN`。第二条命令输出实际的回环地址，使用 SupaMec Core 的 `--core` 参数连接。默认端口 7477，可在配置中设 `port`。程序按账号隔离 SQLite 工作区，展现已声明的字段；表单、评论和其他人的身份不进入私人查证。权限检查只返回用户可用性和两个读取权限的布尔值。SupaMec 权限提示中的 `approval:task:read` 对应列表，`approval:instance:read` 对应实例。每次投递都复核当前的业务条件，历史抽屉另按当前账号与对象权限读取已有快照。

### 注册其他私人能力

把业务能力注册在 `personalWorker.capabilities`，通过 `cardBindings` 绑定可信卡片的会话、发送者、项目、实体路由和判断字段。审批与发布两种能力都通过以下端口向原生右栏提供证据。可运行的合成实例见 `core/test/card-source.test.ts` 的 `businessFixture` 和 `scenario`。

```ts
import type { EvidenceContract } from './ports.ts'

const evidence: EvidenceContract = {
  entityType: 'deployment', version: '1', title: {zh:'发布记录', en:'Deployment'},
  fields: [
    {key:'rollout', kind:'text', label:{zh:'发布批次', en:'Rollout'}},
    {key:'finished', kind:'boolean', label:{zh:'已经结束', en:'Closed'}},
    {key:'deployStart', kind:'instant', label:{zh:'开始时间', en:'Start time'}},
  ],
}
```

将此对象加入 `descriptor.evidence`。实现 `authorizeEvidence({owner, project, entityKey, entityType})`，检查**当前已登录业务账号**对此对象的权限，有权时返回稳定的 `{principal, generation}`，失权时返回 `null`。权限世代在撤权或账号绑定改变时更新。实现 `get(entityKey)` 返回标准 Observation。已声明的字段都须存在且类型精确，`instant` 用整数 Unix 毫秒，`number` 用有限数值；文本和字段数受限。仅登记可在本人客户端展示的字段。Core 会在业务读取两侧核对授权，任何缺项、错误或主体切换均使该次读取不可用于提醒。

适配器完成字段映射后在 Observation 顶层返回 `evidenceVersion`。它标识这次实际输出采用的字段语义，须与 `descriptor.evidence` 中该实体类型的版本一致。缺少版本或版本不符时，该次查证进入重试，不能产生提醒。用户打开历史决定时，Core 再核对会话与业务权限，使用当时的编号、查证时间、展示版本和字段。字段语义或名称改变时增加版本号。旧版编号缺少展示快照时继续显示为普通引用。

可用 `identifierField` 从已注册的文本字段中指定业务编号，这样提醒气泡就能区分同一项目下的具体事项。要从业务待办中心主动发现目标，适配器提供 `discoverKeys(query,{owner,project})`。宿主注册 `personalWorker.discoveryBindings`，指定查询、项目、实体路由、判断条件和知识主题。`getAuthorized(subject)` 在一次真实实例读取的前后核对账号和授权世代，并返回这次读取与授权凭据。用户已经处理或转交的节点在投递前会被拦截。飞书适配器的字段可用本机 `lark-cli schema approval.instances.get` 与 `lark-cli schema approval.tasks.query` 复核。[飞书开放平台审批实例文档](https://open.feishu.cn/document/server-docs/approval-v4/instance/get)

### 让新能力进入个人账本

在已有只读能力上实现 `Capability.responsibility(observation): ResponsibilityFact | null`，契约位于 `core/ports.ts`。适配器提供业务状态和双语结论，宿主负责合并同一事项、保存当次证据、读取前复核当前授权。飞书审批与 Codebase MR 共用这条路径及 SupaMec 历史查证侧栏。

| 输入 | 含义 |
|---|---|
| `policy`、`category` | 本人责任的策略范围与业务类别。宿主将范围与 owner、项目、实体和业务授权绑定 |
| `phase` | 本人需处理为 `pending_me`，有业务证据表明正在等他人为 `waiting_other`，解除责任为 `released`，已确认了结为 `done` |
| `revision`、可选 `reopenAt` | 适配器提供可排序的业务版本或时间。已完成个人节点若需重开，可用新任务开始时间作为额外依据 |
| `conclusion`、`conclusionEn` | 经过该次观测核实、可直接向用户展示的结论。旧库仍可读取原语言文本 |
| 可选 `resolutionScope` | 明确终结的是个人节点（`personal-step`）或整个不可重开的实例（`final-instance`） |

在黑盒验证中先从 `GET /api/ledger` 读取事项，再从 `GET /api/obligations/:id` 的历史取得观测引用，最后请求 `GET /api/obligations/:id/observations/:readId`。测试交接前后字段、另一事项的有效观测引用及查看时业务撤权。客户端从接口读取来源名称、字段标签和类型。可参照 `core/test/lark-approval.test.ts` 的 `keeps the original private proof`。

若同一连接器的授权会轮换，能力可实现 `discoverAuthorized(query, scope)`，返回 `{keys,grant}`。其中 grant 绑定本次扫描使用的业务身份与授权世代。即使服务端待办列表成员未变，宿主也能发现新授权还缺少个人事项，重新读取实例并唤醒 Watch。详情和历史字段仍需通过当前实例权限检查。

## 飞书后台会话感知

在个人启动配置中增加 `larkx` 后，Core 使用已登录的 `@byted/lark-chat-ops` 0.3.0 账号收取消息。给 `userId` 填该 SDK 的本人数字 ID，给 `roomIds` 填明确关注的数字会话 ID。若需本人 SDK 目录全量及随后到达的新会话，显式设为字符串 `"all"`。SDK 的数据目录和 Python 路径可沿用旧 Spy 的配置。真实账号示例不入库。

```json
{
  "account": "work",
  "region": "feishu",
  "userId": "100001",
  "roomIds": ["200001"],
  "home": "/absolute/path/to/lark-chat-home",
  "python": "/absolute/path/to/lark-chat-venv/bin/python"
}
```

这段 JSON 是 `larkx` 字段的值。需要审批卡片主动关注时，在对应 `projects[]` 项加入 `card`。例如 `{"roomId":"200001","authorId":"300001","origin":"https://cases.example.test","pathname":"/approval/detail","parameter":"instance_code"}`。将地址换成真实卡片打开的 HTTPS 来源及路径，保留项目审批定义和签名约定。当前一个项目可绑定一个卡片入口。业务列表发现和卡片收取共用同一项目、实体与提醒策略。

启动 `npm run core:approvals -- --config FILE` 后，带本人令牌的 `GET /api/account/feed` 可查询连接与覆盖缺口。后台独立运行，可同时启用 `accountChats` 供 SupaMec 按需阅读官方会话。启用私有感知会持久关闭该数据库的共享目录、归档与事件流，按归属和当前授权读取的个人入口继续提供提醒、历史证据及收件箱中的来源状态。后台监听与历史读取只调用只读 SDK 接口。本地缓存中有记录、服务端无法证实时会出现待核验区间。Core 只保存区间和待核验状态，缓存正文不会产生主动提醒。

真实账号只读验收可运行 `node core/tools/eval/feishu-feed.ts ACCOUNT SDK_HOME SDK_PYTHON 30 REPORT.json`。它选一个近期的小会话，中断本进程的 SDK 流 60 秒再恢复，全程保留其他应用的网络连接。结束后清除临时归档，报告只有本地／服务端新增 ID 数、缺失数、缺口和时延样本数。运行期间无需打开 SupaMec。

使用 `node core/tools/eval/feishu-alias.ts CLI_PROFILE SDK_ACCOUNT SDK_HOME SDK_PYTHON REPORT.json` 可复核两个已授权读取接口的时间与 ID 差异。程序最多选择一个小会话候选，在两端各读一页。官方原始历史给出毫秒时间，同一官方 ID 的展示记录可补充正数位置。仅统计同秒、同文字、两端各出现一次的未编辑普通消息，并单列位置吻合、冲突和重复。目录截断与历史截断在报告中各有字段。没有匹配文本也会如实输出；同名会话、局部吻合和旧 Spy 的同名私聊元数据均不能用于写入永久别名。

## 回放包

必需文件为 `conversations.json`、`participants.json`（数组）及 `changes.jsonl`（一行一条 Change）。
会话可附 `aliases: Ref[]`。可用 `isOwner: true` 或构造参数 `owner` 指定本人；也可从本人回显或唯一 human 推定。
可选的 `gaps.json` 为含 stream、from、to、reason 的数组；`probe.json` 与 `write-behavior.json` 均用规范会话 Ref 作键。
回补窗口两端都包含。watch 从游标后一项继续，支持 AbortSignal。写入结果保存在回放实例内，已入库的回显保存在 Archive。
常规测试使用真实回环 TCP。执行环境拒绝 bind 时，测试会报告 EPERM，并通过内存连接对验证同一 HTTP 服务和 SSE 字节流。

## Codebase 合并请求

`npm run core:personal -- --config FILE` 是个人宿主入口。原审批配置可继续使用 `core:approvals`。只使用 Codebase 时，准备已登录本机个人账号的 `bytedcli`，用 `bytedcli --json codebase user get` 确认 `data.User.Id` 与 `TenantId`，用 `bytedcli --json codebase mr get -R REPO IID` 确认 `data.repository` 的路径与 ID。将示例替换为本人项目，Core 与 SupaMec 进程使用同一个 `SUPAMEC_CORE_TOKEN`。

```json
{
  "owner": "local-owner",
  "stateDirectory": "/absolute/path/to/personal-state",
  "capabilities": [{
    "name": "codebase-mr",
    "version": "1",
    "settings": {"userId": "10", "tenantId": "0"},
    "projects": [{
      "project": "研发项目",
      "repositories": [{"path": "demo/work", "id": "101"}],
      "review": {
        "repository": "/absolute/path/to/policy-git",
        "refspec": "refs/heads/project",
        "path": "项目约定.md",
        "ref": "project-handbook",
        "heading": "评审跟进",
        "field": "提醒时限",
        "signers": ["ssh-ed25519 REPLACE_WITH_PROJECT_DECIDER_PUBLIC_KEY"]
      }
    }]
  }]
}
```

在签名 Git 版本的「评审跟进」标题下写入一行 `- 提醒时限：48 小时`。该约定从 MR 创建时计时，到点再确认本人是否仍待评审。需要跟进自己创建的 MR 时，在同个项目加上 `authored` 并指定该角色的约定。已启用审批的配置可在原根对象追加同样的 `capabilities`。将条目的 `enabled` 设为 `false` 并重启 Core 即停用。

打开 SupaMec 的「个人提醒 → 查看判断依据 → 查看业务查证」阅读 MR，再按 Esc 打开决定引用的知识版本。复验 `node --test core/test/codebase-mr.test.ts` 会执行合成 CLI、切换授权、重启和四组记忆对照；有本机验收宿主时，设置 `SUPAMEC_MR_GALLERY` 为宿主可执行文件，`SUPAMEC_MR_PICTURES` 为已有空目录即可截图。

默认每 15 分钟发现待本人评审的 MR，每 30 分钟发现本人正在等评审的 MR。扫描超过 20 秒时，该项目仓库的这一条查询将下一轮间隔加倍；恢复正常后回到原周期。

## 录制与复验同一批 MR

在实现分支先运行 `npm ci`。本机实测环境为 Node.js 24 与 bytedcli 0.207.0。下面两条命令使用前文的配置示例，目录应已存在且仅本人可读。

```sh
npm run core:record-mr -- record --config config.json --file private/review.jsonl --project 研发项目 --repo demo/work --query review
npm run core:record-mr -- replay --config config.json --file private/review.jsonl --project 研发项目 --repo demo/work --query review
```

`record` 使用配置中本人启用的仓库与角色，创建只允许本人读写的文件，遇到同名文件会停止。原始响应只留在本地。断开业务端后仍可用同一配置运行 `replay`，比较两次返回的匹配数。要复验“我创建且正在等评审”的队列，将两条命令的 `--query` 都改为 `authored` 并选用另一份录制文件。

## 从 Argus 自动修复卡片进入同一条 MR

在启用了 `codebase-mr` 的项目条目中加入下列字段，并在同一份 `larkx` 配置里允许对应会话。两个 ID 分别使用当前 SDK 会话与机器人实际的十进制 ID。来源填本组织 Codebase 的 HTTPS origin，须与 MR 直链完全一致。

```json
{
  "argusCard": {
    "roomId": "222222",
    "authorId": "333333",
    "origin": "https://code.example.test"
  }
}
```

已授权卡片给出唯一直链时，Core 按项目与角色复核当前 MR，使用同一份评审时限约定。从 SupaMec「个人提醒 → 查看判断依据」可打开有权限的原卡，再进入「查看业务查证」。服务端只返回标题时，Core 会提前查询本项目已经启用的角色队列；本人无需跟进时收件箱保持安静。
