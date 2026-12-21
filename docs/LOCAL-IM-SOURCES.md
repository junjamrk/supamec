# 微信和企业微信本机来源协议

**微信 Pad 风险高。首次登录后约一天内可能被强制下线，也有封号风险。** 已删除、未同步、已过期或本机无法读取的数据可能无法恢复。确认风险不代表平台授权，也不保证能找回历史记录。

[来源入口](../packs/local-im/index.ts) 的 `createLocalSources({ fetch, computerUse, desktopHost })` 返回五个本人身份的 `SourceAdapter`。下表描述 SupaMec 自定义的本机服务接口。包内没有微信协议实现、数据库解密、系统安全设置变更或第三方 IM 库。桌面操作只通过宿主注入的提供方执行。验证范围限于离线模拟。

| 来源 | 固定 `connectorId` | 能力 |
| --- | --- | --- |
| `wechat.reader` | `wechat-reader` | 已安装的本机 HTTP 读取服务。联系人、群、历史、媒体引用，每 30 秒轮询 |
| `wechat.pad` | `wechat-pad` | 自托管服务显示登录二维码，提供历史、实时事件、媒体引用、定向文字发送和回复 |
| `wechat.desktop` | `wechat-desktop` | 只替同账号的 `wechat-reader` 发送和回复 |
| `wecom.reader` | `wecom-reader` | 与微信读取端相同，按企业隔离 |
| `wecom.desktop` | `wecom-desktop` | 只替同账号的 `wecom-reader` 发送和回复 |

## 宿主与安装表单

宿主提供 `SourceContext` 和同一个所有者的 `SecretVault`。连接要求 `live=true` 和非空 `owner`。[来源工厂](../packs/sources.ts) 的 `createSourceAdapters(computerUse?, desktopHost?)` 向本机来源传入 `fetch`。桌面来源使用 `desktopHost`。测试显式注入 `computerUse` 时优先使用该回调。缺少实现时仍能列出来源和查看表单，无法完成相应的连接。列出来源和查看表单不会加载桌面投递实现、访问读取端或操作桌面。

对 `setup.submit` 提交空对象可取初始表单。安装过程中复用同一个适配器和密钥库实例。除 `token` 外均为非密文字段。初始步骤允许省略 `step`。

| 来源 | `step` | 表单字段与返回 |
| --- | --- | --- |
| 两个 Reader | `gateway` | `port` 为无前导零的十进制字符串，范围 1024 至 65535。`token` 是本机服务专用令牌，限 24 至 256 个字母、数字、下划线或短横线 |
| Pad | `gateway` | 同上，另需 `riskAccepted` 精确等于 `ACCEPT`。自托管端显示二维码，SupaMec 返回 `input_required` |
| Pad | `qr` | 用户扫码后仅提交 `{"step":"qr"}`。仍在等待时返回同一步骤。本机请求标识有效期为 180 秒，过期后重新开始 |
| 两个 Desktop | `desktop` | `accountId` 为读取端本人的原生账号 ID。读取端和桌面端本人必须属于同一平台、租户和账号 |

扫码内容、挑战标识和令牌不进入安装响应。安装成功后，`account.id` 是 `tenant/accountId`，`account.label` 是原生 `accountId`。安装记录只存入密钥库的 `<connectorId>/installation`。重新安装产生新授权，重装读取端后须重新绑定桌面端。`revoke()` 停止当前连接，`setup.disconnect` 清除本机安装信息及待处理登录。宿主管理归档清理。本机服务自己的登录状态由该服务管理。

## 平台身份与归档

微信使用平台 `wechat`、租户 `personal`。企业微信使用平台 `wecom`、租户为原生企业 ID。原生 ID 区分大小写，符合 `^[A-Za-z0-9_@-][A-Za-z0-9_@.-]{0,127}$`。包括 64 位消息 ID 在内的所有 ID 都是字符串。显示名、备注和列表位置不能作为 ID。

引用由 SDK 的 `formatRef` 生成。下表中的数组先用 `JSON.stringify` 编码为 `nativeId`。

| 引用 | `kind` | `nativeId` |
| --- | --- | --- |
| 本人或联系人 | `participant` | 本人的 `accountId` 或联系人的原生 ID |
| 私聊或群 | `conversation` | `[accountId, roomId]` |
| 消息 | `message` | `[accountId, roomId, messageId]` |
| 媒体 | `entity` | `[accountId, roomId, messageId, mediaId]` |

`me().owner` 是本人的完整 `participant` 引用。宿主向 `SourceRunner` 传入固定的 `connectorId` 作为 `name`，并用 `me().owner` 作为事件收件箱的 `accountId`。归档权限为 `private`。桌面端的 `streams()` 为空，`deliversFor` 只包含对应读取端。微信 Reader 和 Pad 对同一账号使用相同的平台引用，但两者都能读。现有工作会话键包含 `connectorId`，同账号同时启用两条读取路径可能形成两组会话。宿主需要选择该账号的归档来源。

## 本机 HTTP 边界

唯一地址为 `http://127.0.0.1:<port>/supamec/local-im/v1`。请求固定为 `POST`，JSON 使用 UTF-8。令牌只放在 `Authorization` 的 Bearer 头。宿主注入的传输必须直连本机，遵守 `redirect: "error"`、`credentials: "omit"` 和 `AbortSignal`，不得使用代理、环境凭据、重试写入或记录请求。表单不接收 URL、路径、额外请求头或命令。响应必须是 HTTP 200 和 `application/json`，上限 4 MiB。常规调用超时 15 秒，实时事件调用超时 35 秒。

[类型与运行时校验](../packs/local-im/protocol.ts) 定义精确字段。每个请求含 `source` 和 `op`，响应原样带回这两个字段并给出 `result`。除了 `session`、`qr.start`、`qr.check`，其余请求与响应还必须包含顶层 `scope`。本机服务必须在执行前校验真实登录身份及授权，并在响应中给出实际范围。身份、权限或目标绑定失效时拒绝操作，不能照抄客户端提交的范围。

`scope` 只含 `tenant`、`accountId`、`grantId`。`grantId` 是公开的授权版本标识，权限或映射改变时必须更换。任何字段不匹配都会导致当前操作失败。协议对象拒绝额外字段，不允许把原始平台报文、令牌或诊断内容混入响应。

| `op` | 请求的其他字段 | `result` |
| --- | --- | --- |
| `session` | 无 | 当前登录的 `scope` |
| `qr.start` | 无，仅 Pad | `{challenge}`，只在本机登录流程使用 |
| `qr.check` | `challenge`，仅 Pad | `{state:"pending"}`、`{state:"expired"}` 或 `{state:"ready",scope}`。就绪后另用 `session` 核实 |
| `directory` | 无 | `{contacts,rooms}`，本次授权的完整目录 |
| `history` | `roomId,from,to,after` | `{roomId,rows,more,gaps}` |
| `head` | `roomId` | `{roomId,position}`。没有可验证的最新位置时返回 `position:null` |
| `window` | `roomId,first,last` | `{roomId,rows}`，按位置连续返回闭区间内的消息 |
| `events` | 首次带 `since`，后续带 `after`，仅 Pad | `{sequence,rows}`，长轮询返回的批次 |
| `resolve` | `target` | 已核实的精确目标。没有映射时返回 `null` |
| `write` | `delivery` | `{accepted,messageId?}`。受理本身不能确认送达 |
| `receipt` | `idempotencyKey,grantVersion` | 从实际会话回读的记录，无法核实时返回 `null` |

### 目录、消息与缺口

- `contacts` 最多 20,000 项，每项为 `{id,name,kind}`。`kind` 取 `human` 或 `bot`。必须包含本人，本人是 `human`。不得将机器人或系统通知冒充真人。
- `rooms` 最多 10,000 项。私聊是 `{kind:"dm",roomId,peerId}`，群是 `{kind:"group",roomId,title,memberIds}`。成员均来自联系人目录，排除本人，群最多 4,096 名其他成员。同一授权下的私聊不能更换对方。
- 每批 `rows` 最多 100 条。每条为 `{room,kind,sender,id,timestamp,position,text,replyTo?,media?,mentionIds?}`。`room` 是原生 `roomId`，`kind` 与目录一致，`sender` 是原生作者 ID，`timestamp` 为 Unix 毫秒数。`position` 为本会话内稳定的正安全整数。`replyTo` 是本会话的原生消息 ID。本人属性只按作者 ID 判断。
- `mentionIds` 只传原始记录明确提及的成员 ID，可以包含本人。没有可信记录时省略。不得从显示名、正文的 `@` 字符或群名推测。文本原样保留，提及独立记录，不可用于扩大收件人范围。
- 正文最多 65,536 个 UTF-16 码元，只有带媒体的消息可以使用空字符串。每条最多 16 个媒体项，格式为 `{type:"image",id,alt?}` 或 `{type:"file",id,name}`。文件名不可含路径。共享端口只归档媒体引用和描述，不能下载字节、访问本地文件或还原缺失媒体。
- `history` 的 `from`、`to` 为 ISO 8601 时间，含两端。首次 `after=0`，后续取上一页最后的位置。结果必须在该窗口内按位置递增。`more=true` 时该页不得为空。最多报告 100 个 `{from,to,reason}` 缺口，原因取 `expired`、`deleted`、`incomplete` 或 `unverified_local_record`。服务不能把缺失记录当作完整空历史。
- Pad 第一次 `events` 从最近一次验证本人身份开始时的 `since` 含端点重放。后续 `after` 是上一批的 `sequence`。有新消息时序号必须递增。中断重连后按历史补齐，消息位置游标是 `[roomId,position,完整消息引用]` 的 JSON 字符串。历史和实时事件必须使用同一原生消息 ID。无法保证连续位置时，服务应拒绝窗口验证。

### 发送与桌面回调

只有宿主经过外发闸门才能调用连接器的 `write(target, op, idempotencyKey, grant)`。须开启 `writeEnabled`，`grant` 必须等于**实际发送来源**的 `me().grantVersion`。它绑定本次安装、宿主所有者、读取端和写权限，不能替换为网关的 `grantId`。支持纯文字 `send` 和指定同一会话消息引用的 `reply`。不支持提及、线程、附件发送、编辑或撤回。

`target` 在协议内为 `{kind:"dm",roomId,peerId}` 或 `{kind:"group",roomId}`。服务只允许使用预先建立的精确映射。禁止根据昵称、相似名称、当前前台窗口或首个搜索结果选择收件人。`resolve` 必须只读。实施写入时再次核实本人、授权和目标，无法核实时拒绝。

`delivery` 含 `target,text,replyTo?,idempotencyKey,grantVersion,binding`。`replyTo` 使用原生消息 ID。服务必须持久化幂等键及其对应操作，重复请求不得再次发送，同一键对应不同目标或正文时拒绝。`binding` 是适配器生成的操作校验值，服务只需原样保存。重启后宿主使用 `reconcile(key)` 回读，不自动重发。

`receipt` 返回与 `delivery` 同形的字段，另加 `messageId,sender,version`。服务必须独立读取实际发出的消息，核实作者、目标、正文、回复关系和原生 ID。仅有请求副本、点击结果、输入框清空或受理状态时返回 `null`。适配器验证绑定并再次核对账号后才返回带 `read_back` 证据的 `confirmed`。提交后状态不明时返回 `unknown`。

注入的 `LocalComputerUse` 回调签名为 `(request: DesktopRequest, signal: AbortSignal) => Promise<DesktopResponse>`。它只处理表中的 `session`、`resolve`、`write`、`receipt`，沿用相同的信封和回读规则。

## 桌面宿主与字段映射

[DesktopHost](../packs/sources.ts) 由守护进程注入。宿主提供隔离的 `ComputerProvider`、`vault`、`allowed(appId)`、`mappings` 和所有者私有的 `journal`。安装、连接和断开桌面来源都必须使用宿主的同一个密钥库实例。每次检查权限时，宿主都要读取当前的 `computer_use` 矩阵和本机所有者的应用白名单。日志包含正文，宿主负责加密落盘，并提供 `get` 和原子操作 `putIfAbsent`。提供方只接收应用 ID、适配器生成的操作和取消信号。

[宿主适配器](../packs/local-im/host.ts) 只读取 `cfg.connectors` 中以 `wechat.desktop` 或 `wecom.desktop` 为键的条目。每个条目只允许 `{ appId, fields }`。应用 ID 使用 [bundleId](../core/computer/protocol.ts) 的格式，最多 255 个字符。字段值是同一窗口内互不相同的辅助功能 `identifier`，长度为 1 到 256 个 UTF-16 码元，不含空白、控制字符、格式字符或孤立代理码元。安装表单和发送请求均不能指定控件、坐标、按键或命令。

| `fields` 的键 | 控件角色 | 核实的内容 |
| --- | --- | --- |
| `accountId` | `AXStaticText` | 读取端本人的原生账号 ID |
| `tenant` | `AXStaticText` | 企业微信必须提供原生企业 ID。微信可省略，提供时值必须为 `personal` |
| `roomId` | `AXStaticText` | 当前会话的原生 ID，必须唯一匹配读取端目录中的一项 |
| `replyTo` | `AXStaticText` | 被回复消息的原生 ID，普通发送时为空字符串 |
| `editor` | `AXTextArea` 或 `AXTextField` | 窗口内唯一的输入框，写入前必须为空 |
| `send` | `AXButton` | 发送按钮 |
| `messageId`、`messageText` | 各一个 `AXStaticText` | 当前会话最后一条消息的原生 ID 和正文 |

安装和重新连接都要核对读取端的安装标识、账号、租户和授权版本。适配器只观察当前窗口，同一次观察必须给出唯一的账号和会话证据。它用密钥库中对应读取端的 HTTP 接口核对目录，无法确认就拒绝连接。发送前还要核对目标、编辑框、回复关系和末条消息。发送后通过读取端独立回读。密钥库中的授权被替换或操作权限被撤销时，适配器停止后续操作。

唯一验证过的映射示例是[离线脚本里的两组模拟字段](../scripts/session-model/verify-desktop-host.mjs)。`invalid.fixture.personal` 和 `invalid.fixture.company` 都是模拟应用。[Mac 快照解码器](../core/computer/protocol.ts) 从 `snapshot.elements` 读取控件类型、标识和原始值。真实应用的控件映射尚未验证，缺少标识或值、内容有歧义或被截断时会拒绝连接。适配器不会猜测真实控件，也不会按窗口标题或显示名选择会话。

## 离线验证

运行 `node scripts/session-model/verify-desktop-host.mjs` 后执行 `npm run typecheck`。脚本只使用模拟提供方、注入的 HTTP 函数、内存密钥库和内存日志。它验证两种桌面来源的安装、投递、重建适配器后的幂等回读、权限撤销和目标歧义处理。脚本拦截第三方 IM 库的加载，不访问真实应用或网络。

[验证脚本](../scripts/session-model/verify-local-im.mjs) 使用固定的 HTTP 和桌面响应、内存密钥库、内存 SQLite、真实的 `SourceRunner` 和工作会话投影。它覆盖安装、风险确认、授权切换、目录和媒体、分页、实时中断、账号隔离、错发防护、并发幂等及回读。运行 `node scripts/session-model/verify-local-im.mjs` 后执行 `npm run typecheck`。未接入注册表时，另用 `tsc -p tsconfig.json` 检查所有包。没有验证真实设备、第三方服务或登录。
