# SupaMec

SupaMec 是运行在本机的个人智能体。它持续接收已授权的变化，把请求和承诺整理成事项，派给合适的专家处理，并依据可验证的结果积累经验。

**Node.js Core · 原生 SwiftUI 客户端 · SQLite · 可选 IM 扩展**

## 先跑一个本地任务

安装 Node.js 24 和 npm。在项目根目录运行以下命令即可验证应用市场、长期记忆和本地工作流。使用公共 npm 源，无需 IM 账号。沙箱测试需要 macOS 或具备相应隔离能力的 Linux 环境。

```sh
git clone https://github.com/junjamrk/supamec.git
cd supamec
npm ci
npm run typecheck
npm run core:test -- core/test/verified-transfer.test.ts core/test/local-workflows.test.ts
```

- **处理代码**　复现单文件 CI 失败，隔离执行修复，核对通过后另存副本。
- **处理日常事务**　从不同版本的承诺中提取最新记录，区分自己的承诺和等待对方的事项。
- **扩展来源**　用 [Python 示例](examples/local-app/producer.py) 或本地事件协议接入新系统。需要消息上下文时再配置 [IM 扩展](docs/IM-PROTOCOL.md)。

## 在 Mac 上启动

桌面端需要 macOS 13 或以上版本和带 macOS SDK 的 Swift 工具链。安装 npm 依赖后执行以下命令。

```sh
npm run dev:desktop
```

启动器构建 `dist/SupaMec.app`，连接 `127.0.0.1:8766`。首次由启动器创建的 Core 进入观察模式。想先看合成会话，或检查当前连接和外发模式，见[用户指南](docs/USER-GUIDE.md)。

分发给其他用户时构建自带 Core 的应用：

```sh
npm run app:package                       # dist/SupaMec.app，内含 Node 24 与 Core
MEC_CODESIGN_IDENTITY="Developer ID Application: …" MEC_NOTARY_PROFILE=supamec \
  bash clients/supamec-mac/scripts/build-app.sh --release --notarize
```

不带 `--core` 打开时，应用复用 `~/.mec` 上已在运行的 Core，否则自行启动内置 Core，退出时一并停止，日志在 `~/.mec/logs/core.log`。内置 Core 默认观察模式，在界面里打开发送后会记住；`MEC_CORE_MODE=live` 直接以可发送启动，`MEC_CORE_MODE=observe`（等同 `--observe-only`）则本次运行无论之前如何设置都不外发。开启外发后，每次外发仍受自主等级矩阵约束。`MEC_NODE_BINARY` 指定打包用的 Node，须为 nodejs.org 官方构建。

真实派工需要另行配置执行模型和对应授权。标准安装不包含组织内部的业务包、训练数据或账号凭据。飞书个人账号通过你自行安装的 [LarkAgentX](docs/IM-PROTOCOL.md#飞书) 接入，也可改用官方飞书 CLI。公开快照不包含早期私有 Git 对象，[迁移实验](docs/VERIFIED-TRANSFER.md)区分了可直接复现的项目与需要历史仓库的项目。

## 在手机和网页上访问

### 本机网页端

网页端在 `clients/supamec-web`，直接读写本机 Core，不另存数据。先启动 Core，再启动网页服务：

```sh
npm start          # Core，127.0.0.1:8766
npm run web:dev    # 网页端，http://127.0.0.1:5178
```

浏览器打开 `http://127.0.0.1:5178` 是桌面工作台，`/mobile` 是手机端预览。网页服务只监听本机回环地址，把 `/core/api/*` 转发给 Core 并在服务端附上 `~/.mec/api-token`，令牌不进入浏览器。`SUPAMEC_CORE_URL` 改 Core 地址（只接受 `127.0.0.1` 或 `localhost`），`SUPAMEC_WEB_PORT` 改端口，`MEC_STATE_DIR` 或 `MEC_CORE_TOKEN` 改令牌来源。

### 手机端

远程访问让手机端通过你自己的 [Tailscale](https://tailscale.com) 网络（tailnet）访问这台 Mac 上的 Core，默认关闭，不会暴露到公网。

1. 在 Mac 上安装并登录 Tailscale，并在 Tailscale 管理后台的 DNS 页开启 HTTPS 证书。
2. 在应用的「设置 → 远程访问」打开开关。Core 另开一个本机端口（默认 `8767`），用 `tailscale serve` 把它发布为 `https://<机器名>.<tailnet>.ts.net:8767`，只有同一 tailnet 的设备能访问。原有的 `127.0.0.1:8766` 不变。
3. 点「配对新设备」，用手机相机扫码，打开 `https://<机器名>.<tailnet>.ts.net:8767/mobile`。令牌放在链接的 `#token=` 片段里，浏览器不会把片段发给服务器；页面首次打开时把令牌存在手机上并从地址栏抹掉。令牌只显示一次，Core 只保存其哈希。

手机端页面由远程访问端口直接提供，静态文件不需要令牌，所有 `/api` 调用都要带设备令牌。配对设备可以查看待办、线索与偏好，审批、追问 Agent、一键急停；不能修改模型密钥、连接器、Vault、MCP、插件、AgentSpec、自主等级或远程访问本身，手机端会隐藏这些操作。在同一页可随时撤销设备，撤销立即生效。连续输错令牌会被限流。手机端与 API 同源，无需额外配置；部署在其他域名的网页端需要在 `~/.mec/config.json` 的 `remote.allowedOrigins` 中列出自己的来源（如 `https://app.example.com`）；`remote.enabled` 和 `remote.port` 设定默认值，应用内的开关会覆盖默认值。

## 仓库导航

| 要做的事 | 从这里开始 |
| --- | --- |
| 了解跨场景接入与验收范围 | [产品评估](docs/SUPERAGENT-ACCEPTANCE.md) · [IM 接入](docs/IM-PROTOCOL.md) · [签名分发](docs/APP-DISTRIBUTION.md) · [RSI 实测](docs/RSI-TRIALS.md) |
| 不接 IM，安装一个本地应用，或运行已冻结的 Bitcoin 模拟演示 | [应用市场与观测协议](docs/APP-MARKET.md) · `npm run showcase:bitcoin` |
| 从 Python 提交事件，独立验收修复或承诺台账 | [跨语言接口](docs/LOCAL-APP-PROTOCOL.md) · [本地工作流与派工学习](docs/LOCAL-WORKFLOWS.md) |
| 判断过去的经验是否提高新任务的成功率 | [长期记忆与迁移对照](docs/VERIFIED-TRANSFER.md) · [逐题结果](docs/evidence/verified-transfer-2026-12-15.json) |
| 修改 Core、运行测试或校验数据库迁移 | [Core 开发指南](core/README.md) |
| 构建、签名或验证 Mac 客户端 | [Mac 开发指南](clients/supamec-mac/DEVELOPMENT.md) |
| 查找数据归属、接口边界和扩展包接入点 | [架构说明](docs/ARCHITECTURE.md) |
| 调整客户端视觉与交互 | [设计规范](DESIGN.md) |
| 查看已采用的技术决策、后续目标和验收条件 | [架构决策记录](docs/adr/) · [路线图](docs/ROADMAP.md) |
| 查看 2026-12 重构的设计记录，以及冻结（保留但不在默认路径上）的组件 | [设计记录](docs/design-2026-12/) · [冻结组件](docs/FROZEN.md) |
