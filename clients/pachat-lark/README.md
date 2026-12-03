# Pachat Lark 原生只读起点

A6 的 macOS 13+ 客户端从 Pachat Lark 0.4.0 提取会话列表、原生时间线和消息气泡。执行 `swift run PachatLark --fixture` 打开窗口，在左栏切换两组合成会话。`swift build` 编译客户端，`sh test-native.sh` 用 Swift 6 工具链验证原生离屏渲染、会话切换、回显合并及启动参数。测试兼容独立 Command Line Tools。`swift run PachatLark --check-fixture` 在终端读取同一份夹具。

| 原工程路径及 SHA-256 | 本目录中的实现 | 保留的行为 |
|---|---|---|
| `native/Sources/ChatView.swift`，`c938c322646724d85a716fc5e5b51996c920cfc8db1fa34c253c41effd3a2bb0` | `ChatView.swift`、`ConversationStyle.swift` | 会话行选中侧标、标题和预览、按时间顺序显示消息、滚动跟随、本人消息左右对齐、气泡轮廓、引用摘录与长文展开。系统字体和首字头像替代原工程的字体和图片资源。 |
| `native/Sources/Models.swift`，`3e934e619a41272ab912f819fa53e153fd93c0eeafbb181ee65e8c75e418e9e5` | `Models.swift` | 继承 Chat、Message、时间格式及按消息 ID 合并重复回显并保留元数据的逻辑。 |
| `native/Sources/RichMessageContent.swift`，`dfdccbce0aceaab952013be95768d696e414eee61afd5218519bd4e7bd5cb805` | `Models.swift` | 保留富文本数据形状，消息可显示文字摘要和图片占位。 |

`PachatApp.swift` 由 AppKit 管理窗口，通过 NSHostingController 承载 SwiftUI。`ReadOnlyInbox` 的唯一输入为 SwiftPM 明确列入资源的 `fixture.json`。该 JSON 为本次新编的合成数据。启动器只接受默认样例、`--fixture` 或无界面校验；其他参数返回 64。产品 target 只依赖 PachatClient，源码与资源清单中没有旧 Node 后端、登录账号、发送、网络监听或外部媒体。Core 接入、Pachat 其他原生工作流和 owner 的界面验收在后续 PR 中完成。
