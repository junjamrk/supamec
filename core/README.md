# v2 个人账本内核 · P0

在仓库根目录使用 Node 24，直接运行 TypeScript。验证命令为

```sh
npm run core:typecheck
npm run core:test
```

## 用 Pachat 查看一条合成私人提醒

让启动器将同一个临时 `AIU_CORE_TOKEN` 注入 Core 与 Pachat 的进程环境。先在仓库根目录启动 Core，再将它输出的回环 URL 交给 Pachat。`PACHAT_SOURCE` 指向本机 0.4.0 原工程，首次构建后直接使用生成的应用。以下示例使用固定端口，省略 `--port` 或指定 `--port 0` 可自动分配端口。

```sh
npm --silent run core:personal-fixture -- --port 8765
# 在另一个具有相同环境的终端，从仓库根目录启动客户端
cd clients/pachat-lark
bash host/build-host.sh "$PACHAT_SOURCE" ./build-host
"./build-host/Pachat Core.app/Contents/MacOS/PachatCore" --core http://127.0.0.1:8765
```

示例通过 PersonalAgent 写入一份交接责任约定、本人关注和一条质检签字观测。Core 的私人收件箱会出现一条提醒，打开后可核对 Decision 的知识版本和证据引用。此模式固定使用合成账号 `fixture-engineer`，数据写入临时 SQLite。直接启动 `node core/tools/personal-fixture.ts --port 0` 时，父进程可读取 stdout 的单行 URL，在联测结束后向该子进程发送 SIGTERM。Ctrl-C 或 SIGTERM 会关闭监听并清理临时数据。

## 目录与端口

| 入口 | 职责 |
| --- | --- |
| `domain.ts` | Ref 编解码、消息块、Change、Observation、义务与外发意图的类型和校验。 |
| `ports.ts` | `UserSessionConnector` 提供身份、会话、探测、实时流、回补、幂等写入、对账及撤销。可选的 `conversation` 和 `participant` 提供目录元数据。 |
| `ports.ts` | `Capability` 声明发现查询、周期、默认新鲜度与实体类型，提供只读的 `discover` 和 `get`。`ModelPort` 为 P1 预留结构化模型输出接口。 |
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

## 回放包

必需文件为 `conversations.json`、`participants.json`（数组）及 `changes.jsonl`（一行一条 Change）。
会话可附 `aliases: Ref[]`。可用 `isOwner: true` 或构造参数 `owner` 指定本人；也可从本人回显或唯一 human 推定。
可选的 `gaps.json` 为含 stream、from、to、reason 的数组；`probe.json` 与 `write-behavior.json` 均用规范会话 Ref 作键。
回补窗口两端都包含。watch 从游标后一项继续，支持 AbortSignal。写入结果保存在回放实例内，已入库的回显保存在 Archive。
常规测试使用真实回环 TCP。执行环境拒绝 bind 时，测试会报告 EPERM，并通过内存连接对验证同一 HTTP 服务和 SSE 字节流。
