# 使用 SupaMec 工作台

## 第一次打开

先在仓库根目录按 [README](../README.md) 安装依赖。想先看界面，可以打开随应用打包的只读样例。它使用合成会话，无需连接 Core 或登录账号。

```sh
npm run app:build
./dist/SupaMec.app/Contents/MacOS/SupaMecMac --fixture
```

要打开本机工作台，执行 `npm run dev:desktop`。启动器会将本机 Core 的地址和令牌一起传给应用。使用新版应用标识 `com.supamec.mac` 首次连接时，应用迁移已有偏好。看到权限提示后，按所用功能到「系统设置 → 隐私与安全性」为 SupaMec 授予麦克风、屏幕录制或辅助功能权限。

## 配置模型

SupaMec 不内置模型网关，摘要、分诊和对话都使用你配置的提供方。最简单的方式是在启动 Core 的环境里设置 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `OPENROUTER_API_KEY` 之一，再在状态目录的 `providers.json`（默认 `~/.mec/providers.json`）中写明模型：

```json
{
  "version": 1,
  "activeProviderId": "openai",
  "activeModel": "<模型 ID>"
}
```

其他兼容 OpenAI 或 Anthropic 接口的服务写在 `customProviders` 中，字段包括 `id`、`kind`（`openai`、`openai-compatible` 或 `anthropic`）、`baseUrl`、`envKey` 或 `authCommand`、`models`。也可以用 `roleBindings` 为 `chief`、`triage`、`coding` 等角色分别指定模型和备选。修改后调用 `POST /api/models/providers/reload` 或重启 Core 生效。

标为 L4 的私密内容只发给数据不离开本机的提供方。回环地址上的服务（例如 `ollama`，即 `http://127.0.0.1:11434`）默认满足要求；远程提供方需要你在配置中写 `"firstParty": true` 才能处理这类内容，否则请求会被拒绝。

## 处理一条提醒

1. 打开「个人提醒」，选择一条已收到的提醒。展开判断依据，核对来源会话、文档或生成提醒时采用的知识版本。
2. 在「事项账本」选择「需要我」，查看尚待自己处理的事项。对于支持推迟的事项，点「推迟提醒」并选择时间。随后可在「已推迟」中找到它。
3. 在账本顶栏打开「个人简报」，按期查看变化。可用的事项及证据取决于 Core 当前连接的来源和账号授权。刚创建的状态目录可能为空。

## 选择运行模式

桌面启动器创建 Core 时默认使用 `--observe-only`。观察模式可以读取已配置的来源并记录本机状态，外发连接器拒绝写入。当需要允许符合外发策略的动作时，用 `npm run dev:desktop -- --live` 创建 Core。实际可用的写操作还取决于连接器、授权和策略。

如果启动器报告 *Reusing healthy Core daemon*，工作台会连接正在运行的实例，该实例沿用原有模式。要在独立状态下试用观察模式，可以指定空闲端口和新的状态目录。

```sh
npm run dev:desktop -- --port 8877 --state-dir "$HOME/.mec-demo" --observe-only
```

退出桌面应用后，启动器会关闭它为本次会话创建的 Core。先前已运行的实例由其原启动方式管理。

新安装可以跳过所有聊天账号。需要从文件或 Python 程序接入时，先在[应用市场](APP-MARKET.md)审核权限并安装。观察模式下[本地执行任务](LOCAL-WORKFLOWS.md)保持排队。要试跑沙箱修复和承诺台账，建议使用独立的状态目录、已审核的模型配置，并保持外部连接器关闭。聊天账号可在日后按[可选 IM 扩展说明](IM-PROTOCOL.md)单独开启。

## 在手机或网页上使用

在「设置 → 远程访问」打开开关后，Core 通过 Tailscale Serve 只对你自己的 tailnet 开放，地址显示在同一页。点「配对新设备」为每台设备生成一枚令牌并扫码配对；令牌只显示一次。配对设备能处理日常事务（待办、审批、追问、急停），但不能改模型密钥、连接器、Vault、MCP 或自主等级。设备丢失时在同一页点「撤销」。

| 状态提示 | 处理方法 |
| --- | --- |
| Tailscale 未安装 / 未登录 | 安装 Tailscale 并登录，然后点「重试」。 |
| 需在管理后台开启 HTTPS 证书 | 在 Tailscale 管理后台 DNS 页开启 MagicDNS 与 HTTPS Certificates，然后点「重试」。 |
| 无法监听 127.0.0.1:8767 | 端口被占用。在 `~/.mec/config.json` 中设置 `remote.port` 为其他端口后重启 Core。 |

## 工作台连不上时

| 现象 | 检查方法 |
| --- | --- |
| 启动超时、端口占用 | 用 `curl -fsS http://127.0.0.1:8766/api/health` 检查默认端口。健康的 Core 会返回 `{"ok":true}`。启动器创建的进程在状态目录的 `core-desktop.log` 记录启动结果。 |
| 提示缺少令牌或身份不符 | 用启动器连接目标实例，核对 `--port` 和 `--state-dir`。启动器优先使用 `MEC_CORE_TOKEN`，其次读取该状态目录的 `api-token`。 |
| 有待办但看不到原文 | 检查来源账号与对应项目的读取授权。重新打开详情时，Core 会核对当前是否仍可读取证据。 |
