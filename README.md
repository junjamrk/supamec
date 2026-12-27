# SupaMec

SupaMec 是住在你自己 Mac 上的个人智能体。它看住你接入的消息来源，把请求和承诺整理成待办与线索，派助手去查资料和改代码，并在你允许的范围内替你起草和发送。回答来自你已经在用的编码 Agent，数据存在本机的 SQLite 和文件夹里。

**Node.js Core · 原生 SwiftUI 客户端 · 本机网页与手机端 · SQLite**

<p align="center">
  <img src="docs/assets/supamec-tour.gif" alt="SupaMec 工作台导览：幕僚首页的决策卡，待办列表与原文依据，线索画布，一个已安装的应用，大脑，设置与市场里的来源" width="100%">
</p>

<sub>录屏来自本机网页端，运行在一个全新的临时目录里，发送关闭。待办来自一个虚构的本机文件来源，行情是应用自带的演示数据，没有接入任何账号或模型。</sub>

## 它做什么

- **看住来源。** 每个账号连接一次，消息先存下来再理解，全部可搜索。来源目录里有 Slack、Telegram、飞书、钉钉、微信、企业微信、GitHub、日历和邮件，也可以把一个 MCP 服务器、HTTP 接口或本机文件声明成来源。
- **待办与线索。** 需要你回复、决定或兑现的事进入「线索与待办」，每条都带着原文依据。同一件事跨会话连成线索，在列表和线索画布两个视图里看。
- **幕僚。** 侧栏顶部的 `Mec` 是你的主助手：出简报，筛出先处理的事，回答你的问题，替你协调其他助手。
- **替你说话，范围由你定。** 每个会话有五档主动程度：只看、拟稿、询问、自动（60 秒内可撤回）、静默自动。涉及承诺、钱、敏感内容和第一次联系，无论哪一档都先问你。每条外发都由 Core 检查后发出，最多发一次；结果不明时交还给你，不靠猜测重试。
- **派助手干活。** 助手跑在你本机的编码 Agent 上（Claude Code、Codex、Antigravity、Pi 等），经 ACP 驱动。能改文件的助手只在自己的工作树里改。改动由宿主核对：检查没过就不算完成，没法检查的会标明未核实。
- **应用。** 应用是会话右侧的一个页面，带自己的数据和动作。每个应用一个进程，动作由 Core 执行并经你批准。
- **大脑。** 关于你、知识、技能和学习动态，是你电脑上的普通 Markdown 文件。不用向量嵌入，每条记忆写明出处，可以整段撤回。
- **手机。** 手机端经你自己的 Tailscale 网络访问这台 Mac，可以看待办、审批、追问助手和一键急停。

各个界面在哪里、每个术语指什么，见 [体验指南](docs/DOGFOODING-GUIDE.md) 的第 1 节。

## 现在到哪一步

这是早期版本。自动测试、四套 TLA+ 模型和默认安装的验收脚本都在仓库里，可以重跑。真实账号和真机上的表现还在逐项核对，清单见 [真机验证清单](docs/VERIFICATION.md) 和 [上线走查](docs/LAUNCH-READINESS.md)。第一次试用请按下面的做法，用单独的数据目录和只看模式。

## 先看一遍界面

需要 macOS 13 或以上、Node.js 24 和 npm。桌面端另需带 macOS SDK 的 Swift 工具链。

```sh
git clone https://github.com/junjamrk/supamec.git
cd supamec
npm ci
```

下面两种方式都用单独的数据目录 `~/.mec-demo` 和端口 `8877`，不碰默认的 `~/.mec`。`--observe-only` 让这次运行无论如何都不外发。

### Mac 桌面端

```sh
npm run dev:desktop -- --port 8877 --state-dir "$HOME/.mec-demo" --observe-only
```

启动器构建 `dist/SupaMec.app`，拉起 Core 并打开应用。退出应用时，它启动的 Core 一并停止。

### 本机网页端

```sh
# 终端 1：Core
npm start -- --port 8877 --state-dir "$HOME/.mec-demo" --observe-only

# 终端 2：网页服务，只监听 127.0.0.1
SUPAMEC_CORE_URL="http://127.0.0.1:8877" MEC_STATE_DIR="$HOME/.mec-demo" npm run web:dev
```

浏览器打开 `http://127.0.0.1:5178` 是桌面工作台，`/mobile` 是手机端预览。

> 不带参数的 `npm start` 以可发送模式启动。第一次运行请带上 `--observe-only`。

网页服务把 `/core/api/*` 转发给 Core，并在服务端附上数据目录里的 `api-token`，令牌不进入浏览器。在网页端保存模型密钥之前，先运行一次 `npm run app:swift-build`，它会编译钥匙串辅助程序。`SUPAMEC_CORE_URL` 只接受 `127.0.0.1` 或 `localhost`，`SUPAMEC_WEB_PORT` 改端口，`MEC_STATE_DIR` 或 `MEC_CORE_TOKEN` 改令牌来源。

### 只读样例

构建过桌面端之后，可以不连 Core 打开一份合成会话：

```sh
./dist/SupaMec.app/Contents/MacOS/SupaMecMac --fixture
```

## 接入 Agent 和来源

在幕僚首页的「还没有接入」卡片上选一个本机程序或模型提供方，幕僚就能回答问题。来源在「设置与市场 → 市场」里连接。步骤见 [体验指南](docs/DOGFOODING-GUIDE.md) 的第 3、4 节。

真实派工需要你自己的 Agent 登录或模型密钥。标准安装不包含组织内部的业务包、训练数据或账号凭据。飞书个人账号通过你自行安装的 [LarkAgentX](docs/IM-PROTOCOL.md#飞书) 接入，也可改用官方飞书 CLI。

日常使用默认的数据目录和端口时，直接运行 `npm run dev:desktop`。首次由启动器创建的 Core 处于只看模式。开启发送后，每次外发仍受主动程度约束。

## 在手机上用

远程访问让手机端通过你自己的 [Tailscale](https://tailscale.com) 网络（tailnet）访问这台 Mac 上的 Core。它默认关闭，不会暴露到公网。

1. 在 Mac 上安装并登录 Tailscale，并在 Tailscale 管理后台的 DNS 页开启 HTTPS 证书。
2. 在应用的「设置 → 远程访问」打开开关。Core 另开一个本机端口（默认 `8767`），用 `tailscale serve` 把它发布为 `https://<机器名>.<tailnet>.ts.net:8767`，只有同一 tailnet 的设备能访问。原有的 `127.0.0.1:8766` 不变。
3. 点「配对新设备」，用手机相机扫码，打开 `https://<机器名>.<tailnet>.ts.net:8767/mobile`。令牌放在链接的 `#token=` 片段里，浏览器不会把片段发给服务器。页面首次打开时把令牌存在手机上，并从地址栏抹掉。令牌只显示一次，Core 只保存其哈希。

配对设备可以查看待办、线索与偏好，审批，追问 Agent，一键急停。它不能修改模型密钥、连接器、Vault、MCP、插件、AgentSpec、自主等级或远程访问本身，手机端会隐藏这些操作。在同一页可随时撤销设备，撤销立即生效。连续输错令牌会被限流。

手机端页面由远程访问端口直接提供。静态文件不需要令牌，所有 `/api` 调用都要带设备令牌。手机端与 API 同源，无需额外配置。部署在其他域名的网页端需要在 `~/.mec/config.json` 的 `remote.allowedOrigins` 中列出自己的来源（如 `https://app.example.com`）。`remote.enabled` 和 `remote.port` 设定默认值，应用内的开关会覆盖默认值。

## 打包分发

```sh
npm run app:package                       # dist/SupaMec.app，内含 Node 24 与 Core
MEC_CODESIGN_IDENTITY="Developer ID Application: …" MEC_NOTARY_PROFILE=supamec \
  bash clients/supamec-mac/scripts/build-app.sh --release --notarize
```

不带 `--core` 打开时，应用复用 `~/.mec` 上已在运行的 Core，否则自行启动内置 Core，退出时一并停止，日志在 `~/.mec/logs/core.log`。内置 Core 默认只看模式，在界面里打开发送后会记住。`MEC_CORE_MODE=live` 直接以可发送启动，`MEC_CORE_MODE=observe`（等同 `--observe-only`）则本次运行无论之前如何设置都不外发。`MEC_NODE_BINARY` 指定打包用的 Node，须为 nodejs.org 官方构建。签名与公证见 [签名分发](docs/APP-DISTRIBUTION.md)。

## 开发与验证

```sh
npm run typecheck                              # 类型、导入边界、API 契约、文案资源
npm run core:test                              # Core 测试，在临时目录里运行，网络关闭
bash scripts/plan-to-nine/accept-default.sh    # 按默认安装启动一次 Core 并驱动各项功能
node formal/outbound-send/check.mjs            # 一套模型；另有 app-actions、handed-out-work、message-reading
npm run app:test                               # Mac 客户端测试
```

测试不会写入你的主目录，也不需要 IM 账号。沙箱测试需要 macOS 或具备相应隔离能力的 Linux 环境。

验证分三层，见 [AGENTS.md](AGENTS.md)：少量必要的测试；顺序决定对错的四个部分（以你的名义发送、应用的动作和钱、派给助手的工作、读消息）用 `formal/` 下的 TLA+ 模型；真机上的效果按 [真机验证清单](docs/VERIFICATION.md) 的动线核对。

## 仓库导航

| 要做的事 | 从这里开始 |
| --- | --- |
| 第一次使用，按步骤体验每项功能 | [体验指南](docs/DOGFOODING-GUIDE.md) · [用户指南](docs/USER-GUIDE.md) |
| 了解跨场景接入与验收范围 | [产品评估](docs/SUPERAGENT-ACCEPTANCE.md) · [IM 接入](docs/IM-PROTOCOL.md) · [签名分发](docs/APP-DISTRIBUTION.md) · [RSI 实测](docs/RSI-TRIALS.md) |
| 修改 Core、运行测试或校验数据库迁移 | [Core 开发指南](core/README.md) |
| 构建、签名或验证 Mac 客户端 | [Mac 开发指南](clients/supamec-mac/DEVELOPMENT.md) |
| 查找数据归属、接口边界和扩展包接入点 | [架构说明](docs/ARCHITECTURE.md) |
| 调整客户端视觉与交互 | [设计规范](DESIGN.md) |
| 查看已采用的技术决策、后续目标和验收条件 | [架构决策记录](docs/adr/) · [路线图](docs/ROADMAP.md) |
| 查看 2026-12 重构的设计记录，以及冻结（保留但不在默认路径上）的组件 | [设计记录](docs/design-2026-12/) · [冻结组件](docs/FROZEN.md) |

## 许可

[MIT](LICENSE)
