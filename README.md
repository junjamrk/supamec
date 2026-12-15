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
node --test core/test/verified-transfer.test.ts core/test/local-workflows.test.ts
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

真实派工需要另行配置执行模型和对应授权。标准安装不包含组织内部的业务包、训练数据或账号凭据。飞书 CLI 与可注入的传输接口保留，个人账号的 larkx 适配器需要另外提供兼容 SDK。公开快照不包含早期私有 Git 对象，[迁移实验](docs/VERIFIED-TRANSFER.md)区分了可直接复现的项目与需要历史仓库的项目。

## 仓库导航

| 要做的事 | 从这里开始 |
| --- | --- |
| 了解跨场景接入与验收范围 | [产品评估](docs/SUPERAGENT-ACCEPTANCE.md) · [IM 接入](docs/IM-PROTOCOL.md) · [签名分发](docs/APP-DISTRIBUTION.md) · [RSI 实测](docs/RSI-TRIALS.md) |
| 不接 IM，安装一个本地应用或验证 Bitcoin 模拟观察 | [应用市场与观测协议](docs/APP-MARKET.md) · `npm run showcase:bitcoin` |
| 从 Python 提交事件，独立验收修复或承诺台账 | [跨语言接口](docs/LOCAL-APP-PROTOCOL.md) · [本地工作流与派工学习](docs/LOCAL-WORKFLOWS.md) |
| 判断过去的经验是否提高新任务的成功率 | [长期记忆与迁移对照](docs/VERIFIED-TRANSFER.md) · [逐题结果](docs/evidence/verified-transfer-2026-12-15.json) |
| 修改 Core、运行测试或校验数据库迁移 | [Core 开发指南](core/README.md) |
| 构建、签名或验证 Mac 客户端 | [Mac 开发指南](clients/supamec-mac/DEVELOPMENT.md) |
| 查找数据归属、接口边界和扩展包接入点 | [架构说明](docs/ARCHITECTURE.md) |
| 调整客户端视觉与交互 | [设计规范](DESIGN.md) |
| 查看已采用的技术决策、后续目标和验收条件 | [架构决策记录](docs/adr/) · [路线图](docs/ROADMAP.md) |
