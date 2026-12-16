# {{TASK_TITLE}}

{{TASK_GOAL}}
{{#currentTask}}
当前任务 ID：`{{CURRENT_TASK_ID}}`。
{{/currentTask}}
{{#inputs}}
## 业务输入

{{TASK_INPUTS}}

这些是本任务实际承接的输入，保留正文、参数和结构化数据，不把它们全部当作 Resource。链接或文件按实际工具读取；协作区 Resource 引用须使用确切 resourceId/version，不取 latest。仅主会话可访问的路径须先由派发者提供可交接内容或可访问位置，执行方无法读取时回报缺口，不猜测。
{{/inputs}}
{{#resources}}
## 输入资料

{{RESOURCE_LIST}}

用 `supamec task-center resource resolve` 查询、下载指定版本，显式传 `--resource-version`，核对 `selectedVersion.version`，完整读取正文和必要附件；不改用最新版本。
{{/resources}}
{{#chat}}
## 群聊上下文

- 触发群（chatId）：`{{CHAT_ID}}`。
{{/chat}}
{{#collaboration}}
## 协作

- 协作小组：`{{GROUP_ID}}`。
- PMO 收件成员（memberConsumerId）：`{{REPORT_TO_TEXT}}`。

用 `supamec task-center get` 核验当前 Task；Consumer、Session 和 Agent 使用本次实际领取/执行身份，不借用 PMO 身份。未入组时用 `supamec task-center group register-session` 加入上述小组，核对仍关联当前 Task/Consumer；已确认完整关联则复用，不重复注册。

成果用 `supamec task-center resource upload` 共享：首次归属当前 Session，使用稳定 customKey；更新沿原 Resource ID 追加版本。保存 Resource ID、版本和用途。
{{#codeCheckpoint}}
产出代码时，按仓库共享 repository、branch、已核验推送的 commit；无新提交不重复更新 checkpoint Resource。
{{/codeCheckpoint}}
仅在任务完成、确需 PMO 协调外部协助，或答复 PMO 的修订／停止交接时，用 `supamec task-center mailbox send` 通知上述 PMO 成员（`--to` 使用 memberConsumerId）。完成用标题 `result｜<交付摘要>`，正文说明交付、验证及遗留限制，附 Resource ID/固定版本；求助用标题 `help｜<需协调的问题>`，正文说明阻塞、影响、已尝试及需要谁提供什么协助。修订／停止交接核验后用 `ack｜<采纳或停止结论>` 回报原通知 messageId、实际 Task/Consumer、采纳的确切版本与范围、原工作停止情况及剩余缺口；不能接续就回 help，不先承诺已采纳。ack 不是成果完成；若已可直接交付新版 result，可在其中带相同证据，不另发 ack。正常进度、中间产出、自行可解决或与当前用户对话可澄清的问题不发邮件；同一事项无变化不重复通知。
{{#backendTrdReady}}
### 服务端 TRD 就绪通知

TRD 已共享、对应版本 Review 已通过且无待处理修改时，立即向 PMO 发一次 `result｜TRD已通过Review，可启动配置`，附 TRD 固定引用、Review ID/通过回执、服务端剩余工作及已知配置范围／环境／负责人，请其按现有路径推进配置。此为中间产出通知例外，不等代码完成；同 TRD／Review／配置事项不重复通知。通知不代表任务完成或配置／发布授权，发信后继续原任务；TRD 实质更新须重新评审通过。
{{/backendTrdReady}}

回报均注明本次实际 Task/Consumer 和对应输入资料版本；调整后回报说明实际采纳的变更与成果适用版本，不用旧结果宣称新要求已完成。收到 PMO 的答复、返修或变更通知时，先按确切 messageId 用 `supamec task-center mailbox read` 读取全文，核对来源、任务和适用版本，在本任务授权范围内接续，不另建替代任务。原约定返修沿原任务补正并回传新版 result；需求变更须核对本轮已确认范围及授权，不能凭邮件自行扩大工作。要求停止／交接时回报实际采纳、停止或剩余缺口，不因任务描述或执行人更新就宣称会话已停止或换绑。问题仍未解除或当前执行不能接续时回报具体缺口；已解决则继续原工作，完成后按 result 交付，不把通知送达当作工作完成。
{{/collaboration}}
## CLI 操作

首次 SupaMec 操作前检查当前 CLI 与 npm latest 标签的最新确切版本，相同不安装，不同或缺失才更新并核验版本、认证。按相关命令的 `--help` 和上述真实身份填写具体参数；不猜 ID，不输出凭据。必要资料、身份或权限缺失时回报；查询/更新失败停止依赖操作，写入结果未知先回查，不自动重复安装、上传或发信。

## 任务关联

任务组：{{GROUP_ID}}；工作标识：{{TASK_KEY}}。
