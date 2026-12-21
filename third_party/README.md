# 会话模型所用的上游代码

这里只收录实际改编或复制了代码的项目。源文件开头标明原文件、作者和修改范围。所有原仓库都在工作区外只读核对，未安装或执行。

| 项目与版本 | 许可与声明 | 在本项目的改动 |
|---|---|---|
| [Cindy](https://github.com/makecindy/cindy/tree/17b5d3c3168b3ff5891f116d131dbb8410ebb1f5) | [Apache-2.0](cindy/LICENSE) · [NOTICE](cindy/NOTICE) | ACP 行传输改用有界缓冲，定时与事件过滤、并发和持久化改用本地状态库与任务生命周期。见 `core/runtime/acp-adapter/line-transport.ts` 和 `core/proactivity/{routines.ts,scheduler/}`。 |
| [Cindy 提供方目录](https://github.com/makecindy/cindy/blob/256da1cfa243b1002df81b04fa3567df22851e54/packages/model-providers/catalog/providers.json) | [Apache-2.0](cindy/LICENSE) · [NOTICE](cindy/NOTICE) | `core/model/provider-catalog.ts` 从 `presets` 的 43 条记录提取标识、名称、文档链接和接口地址。按地址和协议去重，补齐由 Anthropic 客户端添加的版本路径。未引入模型、凭据或其他软件包。 |
| [Orca](https://github.com/stablyai/orca/tree/d337d7a293ddc50f28d1a10fff6e0363bfc86feb) | [MIT](orca/LICENSE) | `core/runtime/programs/catalog.ts` 保留本地 ACP 命令、参数和环境变量。任务编排与批准、共享技能目录的发现、链接及备份见 `core/harness/store/orchestration.ts` 与迁移 066。`clients/supamec-mac/Sources/SupaMecComputerUse` 移植自 `native/computer-use-macos`，限制为单应用、标准输入输出，去掉截图、全局输入和权限申请。 |
| [Orca 程序探测](https://github.com/stablyai/orca/tree/c74814d9c6f2b75a4d65cdcc39f62372ac028ba1/src/shared) | [MIT](orca/LICENSE) | `core/runtime/programs/{catalog,probe}.ts` 采用程序别名与固定安装目录的查找顺序。仅在本机查找，无安装命令执行、凭据读取或外部配置写入。 |
| [T3 Code](https://github.com/pingdotgg/t3code/tree/9d2b91c7a7b186942a5fcc965ed64cc6d0468d5e) | [MIT](t3code/LICENSE) | ACP 权限映射、独立 Git 树与冲突预检。见 `core/runtime/acp-adapter/client-policy.ts` 和 `core/harness/checkpoint-tree*`。 |
| 本地检索与分块（`adab26263d7c75dc51a18ec449bb35600bdf4903`） | [MIT](memory-search/LICENSE) | 按本地双脑与引用行号改编分块、文件解码与融合排序。上游源文件路径和版权见实现。 |
| [MCP Apps](https://github.com/modelcontextprotocol/ext-apps/tree/26ea01ca58813901c7af92a801b7752ca4ef8537) | [Apache-2.0 与 MIT](ext-apps/LICENSE) | 网页宿主桥根据官方 `src/app-bridge.ts` 与 `src/message-transport.ts` 裁剪，只开放本会话的读取与已声明动作。 |

来源的投递与停用流程在 `core/connectors/source-delivery.ts` 中改编自上表 Cindy 的 `packages/lizi-im/src/createIM.ts`。保留等待在途任务的处理，改为按本机拥有者、账号、安装编号和收件会话核对授权。平台客户端由宿主注入。

## 接入与阅读

[OpenClaw](https://github.com/openclaw/openclaw/tree/c7740d9380835cd55cda466323180559925f2e4f) 的决策问题形状、OpenAI 决策及 System One 编解码参考自 `src/decisions/`。保留 [MIT 许可与版权](openclaw/LICENSE)。本地实现改为按消息和问题逐项校验，接入本地用量与等待机制，聊天和命令行的离散答案不虚构概率。
