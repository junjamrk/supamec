# SupaMec Lark 原生客户端

合并请求复用个人提醒及现有证据右栏。正式 Core 提供字段与双语标签，原生端沿用应用的字号、缩放、选择和 Esc 返回路径。用合成 MR 在两种窗口尺寸走查的步骤见 [Core 使用说明](../../core/README.md#codebase-合并请求)。

## 在原版 SupaMec 窗口中使用个人提醒

只读审批 Core 的正式入口和配置示例见 [Core 使用说明](../../core/README.md)。没有聊天卡片时，审批中心待办通过同一「个人提醒」进入原版右栏，可查本人节点及促成提醒的知识修订。缺少审批权限时，时间线原位显示缺少的 scope。验收宿主使用 `--approval-source` 走通合成有权路径，使用 `--approval-permissions` 核对缺权限的窗口状态。

从「个人提醒 → 查看判断依据 → 查看业务查证」可打开决定当时采用的审批、发布或其他已注册业务记录。详情沿用原 300 pt 右栏、字体和返回键，展示原始查证时点与当时的字段值。停留在详情时每 15 秒复核读取权限，失焦收起详情。Esc 回到原判断，切回聊天恢复原编辑器与草稿。`host/HostGallery.swift` 用同一个原生窗口走查两种业务能力，并逐像素核对返回后的固定聊天区域。

`host/build-host.sh` 接收本机 SupaMec Lark 0.4.0 工程和一个尚未创建的构建目录。它验证版本和四个修改入口的 SHA-256，在新目录应用增量修改，并用原工程的 `ChatView`、`Window`、`RoomPanels`、`Composer`、设置、字体和资源构建独立的 Core 客户端。旧应用可以继续使用。命令从本目录执行，`SUPAMEC_SOURCE` 指向含 `native/Sources` 和 `native/Resources` 的原工程。

```sh
bash host/build-host.sh "$SUPAMEC_SOURCE" ./build-host
"./build-host/SupaMec.app/Contents/MacOS/SupaMecCore" --core http://127.0.0.1:8765
```

启动器提供同一个 `SUPAMEC_CORE_TOKEN` 给本机 Core 和该客户端。本人会话列表里的「个人提醒」打开私人时间线，「查看判断依据」打开右栏，Esc 或关闭按钮返回。切回原会话可恢复原编辑器、阅读位置和草稿。首次无本机会话时直接展示提醒。会话与附件按启动器的连接地址和令牌隔离；更换令牌会进入另一个本机工作区。正式多账号迁移需要 U3 的稳定 owner 身份。此版本接通 Core 的私人提醒、判断及知识历史版本。点知识引用可查看当时的项目约定；本人有修订权限时可编辑、核对新旧值并确认。等待期支持小时、分钟、秒和毫秒。本人系统提醒支持断线补收。启用下述账号源后，原生会话列表也能显示飞书群聊与单聊。

以匿名样本核对界面时，生成另一份走查用的应用。它在原 AppKit 窗口中执行点击和 Esc，并在两个尺寸保存截图。合成源只在进程内响应。

```sh
bash host/build-host.sh "$SUPAMEC_SOURCE" ./build-gallery --gallery
mkdir -p ./gallery
"./build-gallery/SupaMec.app/Contents/MacOS/SupaMecCore" ./gallery
```

`ordinary` 是打开入口前的普通聊天，`returned` 保留原草稿；`reminders`、`decision`、`dismissed` 依次对应提醒、展开和关闭判断依据。`decision-small` 使用 960 × 600 pt 窗口。走查断言返回同一个 NSTextView、相同草稿、身份栏与原会话阅读区域，并比较抽屉打开和关闭时的图像。测试在独立偏好域运行。

## SwiftPM 隔离读取窗口

macOS 13+ 客户端的会话样例从 SupaMec Lark 0.4.0 提取会话列表、原生时间线和消息气泡。执行 `swift run SupaMecMac --fixture` 打开窗口，在左栏切换两组合成会话。`swift build` 编译客户端，`sh test-native.sh` 用 Swift 6 工具链验证原生离屏渲染、会话切换、回显合并及启动参数。测试兼容独立 Command Line Tools。`swift run SupaMecMac --check-fixture` 在终端读取同一份夹具。

| 原工程路径及 SHA-256 | 本目录中的实现 | 保留的行为 |
|---|---|---|
| `native/Sources/ChatView.swift`，`c938c322646724d85a716fc5e5b51996c920cfc8db1fa34c253c41effd3a2bb0` | `ChatView.swift`、`ConversationStyle.swift` | 会话行选中侧标、标题和预览、按时间顺序显示消息、滚动跟随、本人消息左右对齐、气泡轮廓、引用摘录与长文展开。读取窗口使用原 Figtree 可变字体与首字头像；完整宿主读取原工程自带的图形资源。 |
| `native/Sources/Models.swift`，`3e934e619a41272ab912f819fa53e153fd93c0eeafbb181ee65e8c75e418e9e5` | `Models.swift` | 继承 Chat、Message、时间格式及按消息 ID 合并重复回显并保留元数据的逻辑。 |
| `native/Sources/RichMessageContent.swift`，`dfdccbce0aceaab952013be95768d696e414eee61afd5218519bd4e7bd5cb805` | `Models.swift` | 保留富文本数据形状，消息可显示文字摘要和图片占位。 |

## Core 个人提醒

启动器先通过进程环境注入 `SUPAMEC_CORE_TOKEN`，再执行 `swift run SupaMecMac --core http://127.0.0.1:8765`，作为独立协议检查窗口，其中端口取正在运行的 Core 端口。客户端使用 `X-SupaMec-Token` 请求头。启动器可选择 IPv4 或 IPv6 回环地址，`localhost` 固定解析为 `127.0.0.1`。

个人提醒从 `GET /api/notifications` 读取。“读取更多提醒”沿用服务端的 `after` 游标。刷新从第一页重新核验已展示的提醒和当前选中的决定。撤权、记录不可见或身份变化会移除相关内容，暂时无法连接会标明上次结果尚未核验。选择提醒后，客户端用行内的 `decisionId` 读取 `GET /api/decisions/:id`，核对决定与关注事项的 ID，再显示原因、核验时间、来源证据和知识版本引用。访问被拒绝、记录不可见、Core 离线和协议不匹配时，详情显示对应原因。证据引用可选取；带有效版本号的知识引用可在同一右栏打开，返回后仍显示原 Decision 的依据。

`--fixture` 与 `--check-fixture` 继续只使用 SwiftPM 随包分发的合成 `fixture.json`。`SupaMecApp.swift` 由 AppKit 管理窗口，通过 NSHostingController 承载 SwiftUI。Core 使用临时 URLSession 和启动器令牌。知识 GET 固定到引用版本；本人核对并点击确认后，POST 只传原版本、新值与幂等请求 ID。服务端按当前授权检查，冲突时重新核对当前版本。原 Node 服务、账号目录和发送通道均不属于此 target。

执行 `sh test-native.sh` 会用 URLProtocol 合成服务覆盖鉴权、分页、详情定位、错误状态和离屏渲染。需要保存合成预览时，可给测试进程设置 `SUPAMEC_SYNTHETIC_PREVIEW` 为本地 PNG 输出路径。

## 在原会话中阅读飞书历史

Core 启动配置增加 `"accountChats": true` 即可和个人审批提醒并用。只使用聊天时可省略 `projects`，保留 `profile`、`tenant`、`owner`、`appId`、`openId` 和 `stateDirectory`。使用固定的 `SUPAMEC_CORE_TOKEN` 启动 Core 与 SupaMec。用户身份查询使用所选 profile 的官方 `im +chat-list --types=p2p,group --sort active_time` 和 `im +chat-messages-list --order desc`。每页默认 50 条，`accountChatPageSize` 可设 1 到 50。

会话里的文本、发言者、自己发送的消息和时间进入原版消息行。新增的「更多飞书会话」和「加载较早的消息」各自补取下一页。草稿在原编辑器保存，按账号和会话隔离。当前账号源提供历史读取，发送和媒体展开继续按 v2 计划接入。应用重新激活时，以及本人工作区打开期间每 45 秒，会重新检查已加载的目录和选中会话。断线、换号、撤权和旧请求迟到时，客户端清除失效的内容。官方按需读取和 B1 常驻消息监听分别验收。

合成账号重放使用 `SUPAMEC_ACCOUNT_GALLERY` 指向 `--gallery` 编译的应用可执行文件，`SUPAMEC_ACCOUNT_PICTURES` 指向截图目录，再执行 `node --test core/test/account-chats.test.ts`。真实账号只读冒烟可运行下列命令；它固定所选 profile，使用一页一条的限制和临时 Core，走原生宿主数据模型，输出布尔结果。截图仅来自合成账号。

```sh
node core/tools/eval/supamec-account.ts "$GALLERY_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" "$PROFILE" "$CAPTURES/real-account.json"
```

## 原生窗口的端到端验收

### 原生提醒、断线与原版外观验收

从仓库根目录运行。两个构建目录使用新的本地路径。第二次构建直接编译 SupaMec 0.4.0 的原版窗口、会话与输入框，仅替换测试启动入口。两个窗口共用原资源、合成会话、中文、15.5 pt 字号及关闭动画的设置。

```sh
bash clients/supamec-mac/host/build-host.sh "$SUPAMEC_0_4_0_ROOT" "$GALLERY_BUILD" --gallery
bash clients/supamec-mac/host/build-host.sh "$SUPAMEC_0_4_0_ROOT" "$BASELINE_BUILD" --upstream-gallery
SUPAMEC_RECEIPT_GALLERY="$GALLERY_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" \
  SUPAMEC_RECEIPT_PICTURES="$CAPTURES" node --test core/test/engine-watch.test.ts
```

测试输出 `SupaMec native captures` 路径。将 `RUN` 设为这次的目录，再生成同视口原版截图和分区域的像素对照。

```sh
"$BASELINE_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" "$RUN/original-chat.png"
swift -O clients/supamec-mac/host/compare-chat.swift "$RUN/original-chat.png" \
  "$RUN/typing-before.png" "$RUN/typing-after.png" "$RUN/typing-after-relaunch.png" "$RUN/appearance.json"
```

`active.json` 与 `resumed.json` 记录编辑中和退出期间到达的回执，分别核对 SQLite 中的 Decision、通知请求 ID 与通知次数。所有系统通知请求进入测试接收器。Core 重启时保持窗口打开，验证自动重连后仍是同一输入框且草稿完整。测试还覆盖跨工作区点击和来源撤权。机器上的通知权限和原版设置由用户控制。

### 卡片提醒与来源原文

审批卡片自动触发的回放使用同一个 `--gallery` 原生宿主。从仓库根目录执行以下命令，使用独立的本机 Core 和合成账号。窗口实际点击「个人提醒 → 查看判断依据 → 查看会话原文」，检查来源会话标题与已移出最近 50 条的卡片，再返回同一判断、核对当时的知识版本，并用 Esc 还原原聊天。输出目录中的 `card-original-message.png` 记录原版消息行和定位效果，`card-source.json` 记录来源事件、前后页的焦点、关联判断和三组实际提醒计数。前后截图用于对照身份栏、页头及时间线，输入框单独核对原草稿文字。

```sh
SUPAMEC_CARD_GALLERY="$PWD/clients/supamec-mac/build-gallery/SupaMec.app/Contents/MacOS/SupaMecCore" \
SUPAMEC_CARD_PICTURES=/tmp/supamec-card-screens node --test core/test/card-source.test.ts
```

上述卡片回放会创建临时 Git 仓库及合成的签名人，Core 对发布手册的两次提交验签。展开知识右栏的「查看文档原文」可核对章节、原始第 5 行及提交号。`card-document.png` 保存原生点击后的窗口；`card-source.json` 的 `document` 和 `counts` 记录同一签名人、来源版本与第 48、50、72 小时的实际投递数。另一个 `document-change.json` 保存等待中的同一 Watch 在收到新版前后的决定与原文。

右栏显示 Git 提交号的前 12 位。悬停能查看完整提交号，使用该行的原生上下文菜单可复制完整值。

## 在原生窗口验证更正改变提醒

在仓库根目录执行以下命令，传入以上步骤编译的 `--gallery` 应用。测试创建独立的本机 Core、临时 SQLite、一次性测试凭据和虚拟时钟，运行后输出 JSON 和真实窗口截图。

```sh
node core/tools/eval/supamec-correction.ts "clients/supamec-mac/build-gallery/SupaMec.app/Contents/MacOS/SupaMecCore" /tmp/supamec-correction-screens
```

本人从上一次发布的私人提醒进入同项目的 48 小时约定，核对后手动改成 72 小时。同项目另一次发布已经安排 48 小时核验。测试重启 Core，在第 48、50、72 小时读取真正的私人收件箱，要求累计新提醒为 0、0、1。相同起始库的对照组保留 48 小时约定，三个时点的累计提醒为 1、1、1。再次重启更正组后仍为 1，历史约定可回读，依赖旧版本的人工草稿退回待复核。两组的起始库指纹、投递计数与外发检查记录于截图目录的 `result.json`。


### 后台采集的可见状态

配置了 Core 的 `larkx` 来源时，个人提醒会使用原有的状态行显示后台断开、正在核对历史、尚待回补的区间数，或「本地消息待服务端核对」；正常时自动收起。提醒中的原会话、业务查证和知识版本继续在同一右栏打开。生产配置见仓库的 `core/README.md`。

原生回归可用已构建的 `--gallery` 可执行文件设置 `SUPAMEC_FEED_GALLERY`，通过 `SUPAMEC_FEED_PICTURES` 指定合成截图目录。先运行 `node --test --test-name-pattern='repairs a previously' core/test/feishu-read.test.ts`，用 `node --test --test-name-pattern='local-only SDK receipt' core/test/feishu-read.test.ts` 验证未确认消息的提示与恢复。再运行 `node --test --test-name-pattern='configured background' core/test/lark-approval.test.ts`。第二项实际打开卡片原文与对应审批记录。真实账号的临时归档对账与这两组截图分别留证。

在原生后台感知验收中，`SUPAMEC_FEED_GALLERY` 指向 gallery 可执行文件。`SUPAMEC_FEED_TYPING=1` 让 `core/test/feishu-read.test.ts` 的待核验样本在普通聊天选字时恢复，校验焦点、草稿、选区、系统通知数和整窗像素。

Argus 的原生走查使用 `SUPAMEC_ARGUS_GALLERY` 指向验收宿主可执行文件，`SUPAMEC_ARGUS_PICTURES` 指向已有的截图目录。在仓库根目录运行 `node --test --test-name-pattern='configured Argus.*card first' core/test/codebase-mr.test.ts`。宿主点击合成账号的原卡片及其业务查证，并在 960 × 600 pt 窗口核对同一 MR 编号。

## 私人事项账本

在本人的会话列表打开「事项账本」，点合并请求打开右侧状态历史，Esc 返回列表。启用 Codebase 的项目评审或作者跟进策略后，Core 在当前业务账号下查证责任。失焦收起私有数据，重新激活时再核验。原生验收使用合成账号与同一套生产读取接口。

```bash
mkdir -p "$PICTURES"
SUPAMEC_LEDGER_GALLERY="$GALLERY_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" \
SUPAMEC_LEDGER_PICTURES="$PICTURES" \
node --test --test-name-pattern='keeps one private MR' core/test/codebase-mr.test.ts
```

该回放核对原生宽窄窗口、Esc、返回普通聊天后的草稿及编辑器身份。运行整个 `core/test/codebase-mr.test.ts` 还会检查作者与评审人两种视角、卡片到达顺序、重启、撤权和记忆对照。

飞书审批使用同一账本、责任历史与业务查证组件。审批或合并请求的历史记录都可以点「查看当时查证」。在审批转交例子中，先看转交记录，再回到转交前的待审记录，两条记录各自保留当时的字段。查看权限以打开时的业务账号为准。用新的空目录运行原生撤权验收，测试将在旧证据展示期间撤回合成账号的读取权限。

```bash
mkdir -p "$PICTURES"
SUPAMEC_APPROVAL_LEDGER_GALLERY="$GALLERY_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" \
SUPAMEC_APPROVAL_LEDGER_PICTURES="$PICTURES" \
node --test --test-name-pattern='keeps the original private proof' core/test/lark-approval.test.ts
```

### 以后这类不用管

在事项账本打开一条待处理事项，点「以后这类不用管…」。原右栏会列出候选条件，并按最近 7 天干跑。勾选或取消条件后重新干跑，此前的确认清空。有待处理事项会被一并忽略时，需逐条勾选才能点「启用规则」。启用后账本分组下方出现「我的规则」。规则详情列出被忽略的事项及原因（启用时确认／规则启用后出现）。停用或删除后不再忽略新事项，已忽略的保持原样。规则只作用于起点事项所在的项目，启用时已存在但未确认的事项不受影响。

原生走查用合成的两人单聊和 48 小时请求约定，从同一 Core 的 HTTP 接口完成启用、查看和停用，再回读规则状态：

```bash
mkdir -p "$PICTURES" "$REPORTS"
SUPAMEC_RULE_GALLERY="$GALLERY_BUILD/SupaMec.app/Contents/MacOS/SupaMecCore" \
SUPAMEC_RULE_PICTURES="$PICTURES" SUPAMEC_RULE_REPORTS="$REPORTS" \
node --test core/test/ignore-rules-host.test.ts
```

截图为 `rule-{draft,confirm,enabled,detail,detail-compact,disabled}.png`。`ignore-rule.json` 记录干跑写入数、过期 proof 与漏确认的状态码、启用时和入库时忽略的项数，以及第 48、100 小时的提醒数。`ignore-rule-control.json` 是无规则对照，`ignore-rule-native.json` 是原生窗口点击后的回读。

做普通聊天像素对照时，原版窗口与 gallery 共用 `local.supamec.core.gallery` 的草稿存储。先运行 `defaults delete local.supamec.core.gallery conversationDrafts.v1`，再生成 `original-chat.png`，避免把上一次走查留下的草稿算进差异。
