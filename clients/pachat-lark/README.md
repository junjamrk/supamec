# Pachat Lark 原生只读起点

macOS 13+ 客户端的会话样例从 Pachat Lark 0.4.0 提取会话列表、原生时间线和消息气泡。执行 `swift run PachatLark --fixture` 打开窗口，在左栏切换两组合成会话。`swift build` 编译客户端，`sh test-native.sh` 用 Swift 6 工具链验证原生离屏渲染、会话切换、回显合并及启动参数。测试兼容独立 Command Line Tools。`swift run PachatLark --check-fixture` 在终端读取同一份夹具。

| 原工程路径及 SHA-256 | 本目录中的实现 | 保留的行为 |
|---|---|---|
| `native/Sources/ChatView.swift`，`c938c322646724d85a716fc5e5b51996c920cfc8db1fa34c253c41effd3a2bb0` | `ChatView.swift`、`ConversationStyle.swift` | 会话行选中侧标、标题和预览、按时间顺序显示消息、滚动跟随、本人消息左右对齐、气泡轮廓、引用摘录与长文展开。系统字体和首字头像替代原工程的字体和图片资源。 |
| `native/Sources/Models.swift`，`3e934e619a41272ab912f819fa53e153fd93c0eeafbb181ee65e8c75e418e9e5` | `Models.swift` | 继承 Chat、Message、时间格式及按消息 ID 合并重复回显并保留元数据的逻辑。 |
| `native/Sources/RichMessageContent.swift`，`dfdccbce0aceaab952013be95768d696e414eee61afd5218519bd4e7bd5cb805` | `Models.swift` | 保留富文本数据形状，消息可显示文字摘要和图片占位。 |

## Core 个人提醒

启动器先通过进程环境注入 `AIU_CORE_TOKEN`，再执行 `swift run PachatLark --core http://127.0.0.1:8765`，其中端口取正在运行的 Core 端口。客户端使用 `X-AIU-Token` 请求头。启动器可选择 IPv4 或 IPv6 回环地址，`localhost` 固定解析为 `127.0.0.1`。

个人提醒从 `GET /api/notifications` 读取。“读取更多提醒”沿用服务端的 `after` 游标。刷新从第一页重新核验已展示的提醒和当前选中的决定。撤权、记录不可见或身份变化会移除相关内容，暂时无法连接会标明上次结果尚未核验。选择提醒后，客户端用行内的 `decisionId` 读取 `GET /api/decisions/:id`，核对决定与关注事项的 ID，再显示原因、核验时间、来源证据和知识版本引用。访问被拒绝、记录不可见、Core 离线和协议不匹配时，详情显示对应原因。引用以可选取文本显示。

`--fixture` 与 `--check-fixture` 继续只使用 SwiftPM 随包分发的合成 `fixture.json`。`PachatApp.swift` 由 AppKit 管理窗口，通过 NSHostingController 承载 SwiftUI。Core 的网络上下文只提供读取提醒和决定的两个 GET，使用临时 URLSession 和启动器令牌。原 Node 服务、账号目录和发送通道均不属于此 target。

执行 `sh test-native.sh` 会用 URLProtocol 合成服务覆盖鉴权、分页、详情定位、错误状态和离屏渲染。需要保存合成预览时，可给测试进程设置 `PACHAT_SYNTHETIC_PREVIEW` 为本地 PNG 输出路径。
