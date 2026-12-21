# Mac 计算机使用协议

`supamec-computer-use` 是本地 Swift 可执行文件。SwiftPM 将它与 `SupaMecMac` 放在同一产物目录。应用打包后的位置是 `SupaMec.app/Contents/MacOS/supamec-computer-use`。它只使用标准输入和标准输出。关闭输入流即结束进程。

## 目标应用

宿主按应用授权后，为一个进程设置一个 `MEC_COMPUTER_APP_ID`。每个请求的 `params.app` 必须是完全相同的 bundle ID，区分大小写。宿主应从已批准的配置取得这个值。进程不接受应用名、路径、PID、通配符或应用列表。它拒绝 SupaMec 自身、系统设置、安全代理和已列入阻止名单的密码管理器。

首次读取时目标必须已在运行，且只有一个匹配实例。程序核对运行实例和应用包的标识，按窗口编号核对所属进程，跳过其他进程嵌入的辅助功能节点。应用重启后需要新进程。已识别的安全输入框和系统安全对话框不进入快照。普通窗口文本仍可含私密信息，宿主应限制快照的保存和转发。

程序仅检查已有权限。它不启动应用、不打开设置、不申请权限、不截图、不读写系统剪贴板。合成事件只发给目标进程，且目标窗口必须已经在前台并有焦点。程序不切换前台应用。宿主仍负责审批具体操作，目标应用自身执行操作时可能产生外部效果。

## 请求

每行是一个 UTF-8 JSON 对象，最长 65,536 字节。请求串行处理。字段 `id` 为整数，`method` 为字符串，`params` 为对象。未知字段、错误类型和显式传入的 `null` 会被拒绝。

```json
{"id":1,"method":"getAppState","params":{"app":"com.example.Editor","noScreenshot":true}}
```

| 方法 | 除 `app` 外的参数 |
| --- | --- |
| `handshake` | 无。返回 `platform`、`provider`、`providerVersion`、`protocolVersion` 和 `supports`，不访问应用 |
| `listWindows` | 无。返回 `{app,windows}`，只列目标应用可核验的窗口 |
| `getAppState` | 可选 `windowId`。默认选中目标应用的焦点窗口。没有焦点时仅在可选窗口唯一时选取 |
| `click` | 指定 `elementIndex` 或同时指定 `x,y`，执行主按钮单击 |
| `typeText`、`pasteText` | 非空字符串 `text` 和可选 `elementIndex`。两者均替换焦点文本框的选区，指定索引时必须与焦点一致 |
| `setValue` | `elementIndex` 和字符串 `value`，可为空。按控件当前值的类型转换 |
| `pressKey`、`hotkey` | 字符串 `key`。支持常用单键、`shift+tab`、Shift 加方向键或 Home、End，以及文本框内的 `cmd+a`。完整键表见 [InputArguments.swift](../clients/supamec-mac/Sources/SupaMecComputerUse/InputArguments.swift) |
| `scroll` | `direction` 取 `up`、`down`、`left`、`right`。可选页数 `0 < pages <= 10`，默认 1。可选 `elementIndex` 或 `x,y`，默认在窗口中心滚动 |
| `performSecondaryAction` | `elementIndex` 和控件实际提供的 `action`，仅限 `AXIncrement`、`AXDecrement`、`AXScrollToVisible` |

`getAppState` 和所有动作均可传入 `noScreenshot:true`。坐标用窗口左上角起算的逻辑点，向右、向下为正。坐标和索引互斥。文本和整值参数最多 32,768 个 UTF-8 字节。

动作还可传 `windowId` 和 `snapshotId`。同一进程仅保留最近一份快照。动作默认沿用其窗口。要切换窗口，先调用 `getAppState`。使用非负整数 `elementIndex` 前必须在同一进程读取状态。索引取自 `elements[].index`，与 `treeText` 的行首一致，可能不连续。已有快照时，每次动作前都会重新读取窗口，逐项比对索引、节点身份、角色、标识、标题、描述和可用的原始值。任何一项变化都会返回 `snapshot_stale`，不执行动作。指定 `snapshotId` 后还会核对快照 UUID、窗口边界、焦点索引、选区和树文本。动作成功后使用返回的新快照。

审批后若先调用 `getAppState`，宿主须将新旧快照的 `selection` 一并比较，字段出现、消失或位置、长度变化都应停止本次操作。辅助程序在替换选区或向文本框发送按键前会再次核对焦点、原文和选区。无法确认选区时拒绝这些输入，仍可观察、点击、滚动或向非文本控件发送按键。

## 响应

成功时返回 `{id,ok:true,result}`。状态和动作的 `result` 都包含 `snapshot`、`screenshot:null` 和 `screenshotStatus.state="skipped"`。窗口、应用及快照字段如下。

```ts
type App = { name: string, bundleId: string, pid: number }
type AppWindow = {
  id: number, title: string, x: number, y: number, width: number, height: number,
  isMinimized: boolean, isOffscreen: boolean, platform: { layer: number }
}
type Snapshot = {
  id: string, app: App, window: AppWindow, coordinateSpace: "window",
  treeText: string, elementCount: number, focusedElementId: number | null,
  selection?: { location: number, length: number },
  elements: Array<{ index: number, role: string, label: string, identifier?: string, value?: string }>,
  disabledElementIndexes: number[],
  truncation: { truncated: boolean, maxNodes: number, maxDepth: number, maxDepthReached: boolean }
}
```

`snapshot.selection` 只记录焦点文本框的单一选区。起点从零开始，位置和长度以 UTF-16 码元计，长度为零表示光标。字段不含选中文字。多重选区、范围冲突、越界或缺少可核实的原值时省略。控件未提供范围时，仅已确认的空字符串能确定光标在零处。

`snapshot.elements` 按数字索引升序排列，一项对应一个已核验的窗口节点。数组位置不代表索引。宿主应按实际字段唯一匹配控件。若匹配有歧义或缺少所需证据，应停止操作。

- `role` 取原始 `AXRole`。`label` 优先取非空白的 `AXTitle`，其次取 `AXDescription`，两者都没有时为 `""`。
- `identifier` 取非空的原始 `AXIdentifier`。字段缺失时没有替代标识。
- `value` 只提供未受保护控件的完整 `AXValue` 字符串，最多 32,768 个 UTF-8 字节。原样保留空串、换行和首尾空白。超长、非字符串、掩码、与非空占位文字相同、疑似省略、含异常控制字符或与应用报告的 UTF-16 长度不符时省略该字段。为避免把显示片段当成完整内容，含 `…` 或 `...` 的原文也会省略。缺失不能当作空串。不要从可能截短或合并换行的 `treeText` 推断原值。

动作另返回 `result.action`，含 `path`、`actionName`、`targetWindowId` 和 `verification`。只有 `verification.state="verified"` 代表回读确认了 `property` 所指的变化。`unverified` 表示尚未确认，不能据此重复发送。

失败时返回 `{id,ok:false,error:{code,message}}`。无法读取请求编号或整行超长时 `id` 为 -1。`invalid_argument` 表示请求无效，`app_blocked` 表示目标不允许，`permission_denied` 表示权限不足。`snapshot_stale` 需要重新读取状态。`action_unconfirmed` 表示动作可能已生效，先检查状态再决定是否重试。

## 来源与打包

移植自 `native/computer-use-macos` 的 `d337d7a` 快照，版权归 Lovecast Inc. 所有。修改过的 Swift 文件标有来源和改动。仓库保留 [MIT 许可](../third_party/orca/LICENSE)，打包脚本将其复制到 `Contents/Resources/supamec-computer-use-LICENSE.txt`。上游没有单独的 NOTICE。移植范围不含引用其他项目的前台效果判断、空间枚举和后台切换焦点记录。
