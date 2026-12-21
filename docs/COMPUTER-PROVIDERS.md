# 计算机使用与桌面发送

[提供方接口](../core/computer/provider.ts)只接受一次观察或一个动作。宿主负责应用白名单、动作审批和外发闸门。通用计算机工具不得绕过外发闸门操作消息账号。窗口标题、控件文字和应用返回的内容都可能含有隐私信息或不可信指令。

| 入口 | 当前能力 |
| --- | --- |
| `createMacProvider({ executable })` | 通过本机程序的标准输入输出观察目标应用，按索引点击、输入文字、按键或滚动 |
| `createFreefallProvider(call)` | 返回 `available: false`。已核对的 Freefall 版本无法在每次调用时绑定单一应用 |
| `createDesktopDelivery(provider, allowed, bindings?)` | 可注入已核验的应用映射、结构化辅助功能数据和本机读取端。缺少证据时拒绝操作。未内置微信或企业微信的界面映射 |

## Mac 提供方

`executable` 使用受信任的绝对路径。每个实例只保留一个子进程和一份快照。宿主应按操作会话分配实例，结束时调用 `close()`。同一实例拒绝并发调用。请求超时为 10 秒，空闲 30 秒或进程存活 120 秒后关闭。失效后必须重新观察。

1. 调用 `execute(appId, { kind: 'observe' }, signal)`。区分大小写的 bundle ID 同时传给 `MEC_COMPUTER_APP_ID` 和 `params.app`。所有请求使用 `noScreenshot: true`。
2. 选取返回的原始索引。索引可以从零开始，也可以不连续。动作前重新读取应用当前窗口，核对进程、窗口、边界、焦点、禁用状态和完整控件数组。动作请求携带刚读取的 `windowId` 和 `snapshotId`。
3. 使用动作返回的新状态。它只表示观察结果。点击或按键可能没有独立验证。遇到 `action_unconfirmed`、断线或超时，动作可能已经发生，禁止自动重试。

`type` 使用焦点控件的索引，通过辅助功能插入文字。正文最多 32,768 个 UTF-8 字节。序列化后的整行最多 65,536 字节。`press` 只接受回车、制表、退出和四个方向键。`scroll` 在已核对的窗口中心滚动，页数大于零且不超过 10。

[协议解析器](../core/computer/protocol.ts)要求每次观察和动作的响应都含有 `snapshot.elements`。每项必须含非负整数 `index`、字符串 `role` 和 `label`。可选的 `identifier` 必须是非空原始字符串。`value` 最多 32,768 个 UTF-8 字节，保留换行和首尾空白。原生端会省略掩码值或无法核实完整性的值。缺失值不能当作空字符串。数组长度须等于 `elementCount`，索引不得重复。焦点和禁用项只能引用数组内的索引。

输入文字需要可核实的单一选区 `selection: { location, length }`，按 UTF-16 码元计算位置与长度。零长度表示光标。批准等待中若焦点、文本或选区变化，原快照即失效。无法读取范围时，只有确认内容为空的文本框可推定为零位置光标。

`treeText` 只参与快照整体比较，不解析文字。只有树文本的旧版程序、截断快照、已最小化的窗口和屏幕外窗口均不可用。结构化字段只能证明控件报告了什么。它们不能证明某个微信版本公开了账号或房间 ID。

### 审批和执行结果

在设置的主动程度页打开应用权限。允许一个应用后，助手必须先观察再提议。观察只对发起会话有效，30 秒后失效。一次批准只允许执行一个动作。重启、撤销权限、切换应用或改变相关控件后需要重新观察。正文按实际准备输入的文字匹配披露规则，禁止披露和需要脱敏的动作都会被拦截。

原生端返回的 `action.verification` 决定结果。输入文字时只有 `verified` 且属性为 `elementText` 才算确认。普通点击、模拟按键或滚动可能没有可查证的回读。此时记录为未确认并且不重试。桌面消息另由读取端核实消息身份和正文。

## Freefall

已核对 Freefall `301ada2` 的 MCP、控制服务和命令分发代码。该版本不能在每次操作前核对应用、采集范围和执行条件。[适配器](../core/computer/freefall.ts)在调用前报告不可用，连探测截图也不请求。下表的源码位置相对于该版本的 `src/freefall/`。

| 途径 | 协议限制 | 源码位置 |
| --- | --- | --- |
| 单客户端、专用端口 | 控制服务只检查连接数量。每次请求都重新选择当前会话，无法绑定之前的连接。断开时 MCP 可退回本机会话，观察和动作都可能启动显示器采集 | `server/__init__.py:185–203`、`mcp/__init__.py:80–111`、`server/session.py:1689–1717` |
| 私有采集、后台模式 | `target_app`、`capture` 和确认设置由客户端建立会话时提供。后台输入模式和单应用采集相互独立。`freefall_set_mode` 只改变当前模式。即使处于 `dry-run` 也可能采集屏幕 | `server/session.py:431–478,963–965,1736–1740` |
| `freefall_observe()` | 请求无目标参数。返回 JPEG、帧序号、状态标签、模式和任务。没有目标 bundle ID、进程、窗口、采集范围、确认设置或辅助功能元素表 | `mcp/__init__.py:136–143`、`server/session.py:1714–1725` |
| `freefall_act(lines)` | 支持 `press #N`、`type #N` 等低层命令。服务器按最新帧查元素并经过自己的安全检查。调用方不能指定预期应用、窗口、会话、帧或元素表。返回的字符串列表也会包含拒绝和跳过的命令，无法据此回读目标窗口状态 | `commands.py:300–354`、`server/dispatch.py:651–686`、`brain/loop.py:1314–1401`、`mcp/__init__.py:174–176` |

`freefall_point` 依赖指针模型，`freefall_run_task` 将任务交给规划器。两者都不用于代替单步操作。

## 桌面发送

[桌面桥](../packs/local-im/desktop.ts)返回[本机来源协议](LOCAL-IM-SOURCES.md)的 `LocalComputerUse`。仅传 `provider` 和 `allowed` 时没有可信应用映射，回调报告不可用。宿主可以按 `wechat.desktop` 和 `wecom.desktop` 分别传入 `DesktopBinding`。

- `appId` 来自宿主确认的应用配置。每次读取和操作都会复查白名单。
- `fields` 指定当前应用版本中已核验且唯一的 `AXIdentifier`。账号、企业租户、当前房间、引用消息、最新消息 ID 和正文都须来自专用 `AXStaticText` 的原始值。普通发送要求引用值明确为空。回复要求界面已经选中准确的原生消息 ID。微信租户固定为 `personal`。
- `session` 和 `read` 由同一授权的本机读取端提供。读取端负责核对实际授权，按协议返回 `directory`、`head` 和 `window`。提供方不接收读取端的令牌。
- `journal` 由宿主提供私有持久存储。`putIfAbsent` 原子写入，只有新建成功才返回真。`get` 按键读取，缺失返回 `null`。记录含消息正文和操作绑定，须按账号隔离并保护。写入前先占用幂等键，中断后不得重发。

桥只使用已打开的精确会话。读取端目录必须能核对本人和目标，私聊还要匹配对方 ID。输入前要求唯一的空编辑框，并核对界面最新消息与读取端记录。窗口内还有其他文本框、搜索框或组合框时拒绝输入。输入后再次核对草稿、引用对象、授权、房间和最新位置，才点击已映射的发送按钮。

点击后的新消息 ID 和正文必须能在界面独立读到。确认回执时还会[回读下一条原生记录](../packs/local-im/desktop-reader.ts)，核对位置、消息 ID、作者、房间、正文和回复关系。无法区分并发消息、界面切换或读取端尚未同步时不确认。宿主只能通过 `receipt` 重新核对。

## 离线验证

运行 `node scripts/session-model/verify-computer-provider.mjs`，随后运行 `npm run typecheck` 和 `node_modules/.bin/tsc -p tsconfig.json`。[验证脚本](../scripts/session-model/verify-computer-provider.mjs)只启动自己生成的假标准输入输出进程，注入 MCP 回调和固定读取端数据。它验证协议和拒绝路径，不证明真实桌面、微信、企业微信或 Freefall 可以发送。
