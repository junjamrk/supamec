# Provider 架构调研与 SupaMec Gateway Codex 接入设计

> 本文档按 `/research` 规范基于**一手源码与官方文档**编写：
> - **内部一手源码**：`/Users/bytedance/Documents/task-workbench/apps/task_api/cli/`（`docs/gateway.md`、`src/modelhubBridge/codex.ts`、`src/modelhubBridge/providers/types.ts`、`manager.ts`、`aiden.ts`、`shared/codex-catalog.ts`、`localRuntime/codexRunner.ts`）以及本机运行中的 `supamec gateway` 实例与 `codex-cli 0.172.0` 实测。
> - **社区一手源码与官方规范**：OpenAI Codex (`openai/codex`, `developers.openai.com/codex/*`)、OpenCode (`anomalyco/opencode`)、Vercel AI SDK (`vercel/ai`)、Cline (`cline/cline`) & Roo Code (`RooCodeInc/Roo-Code`)、Pi (`badlogic/pi-mono`)、Goose (`block/goose`)、Aider (`Aider-AI/aider`)。

---

## 1. `smc-workbench` 中 SupaMec Gateway Codex 的一手实现剖析

### 1.1 运行架构与核心文件

| 角色 | 路径 / 地址 | 机制说明 |
| --- | --- | --- |
| 统一本地 Responses 网关 | `http://127.0.0.1:8788/v1`（由 PID 文件动态发现） | 聚合 **SupaMec**（内部端口 `8787`）、**Aiden**（直连 `https://aiden-aiproxy.bytedance.net/v2`）、**Traex**（内部端口 `8318`），对外统一暴露 OpenAI Responses 协议（`/v1/responses`、`/v1/models`、`/health`）。 |
| 网关运行态 PID 快照 | `~/.local/share/local-gateway/data/gateway/gateway.pid.json` | 记录 `pid`、`url`、`openaiBaseUrl`、`startedAt`、`routing`（`production` 或 `ppe`）。`localRuntime/codexRunner.ts` 通过 `process.kill(pid, 0)` 校验存活并解析真实监听地址（绝不接管内部 `8787/8318` 端口）。 |
| 动态轮转鉴权文件（`0600`） | `~/.local/share/local-gateway/data/gateway/runtime/api-key` | 每次网关启动生成本地 Bearer API Key；所有 `/v1/*` 与 `/health` 均校验 `Authorization: Bearer <key>`。 |
| 专用隔离 Codex Home | `~/.config/supamec/gateway-home/` | `supamec gateway codex` 绝不修改用户主 `~/.codex/config.toml`；在专用目录写入 `config.toml` 与 `model-catalog.json`。 |
| 模型目录模板 | `~/.config/supamec/gateway-home/model-catalog.json` | 由 `shared/codex-catalog.ts` 基于官方 `codex-template.json` 构建，统一加上 `SupaMec/`、`Aiden/`、`Traex/` 前缀与 `display_name`（如 `Aiden · PRO-GPT-6-Astra`、`Aiden · Pro-GPT-6-Astra`），让 Codex 原生识别上下文窗口、多模态图片输入和思考档位（`low/medium/high/xhigh`）。 |

### 1.2 `supamec gateway codex` 写入的真实 `config.toml` 契约

验证自 `apps/smc_api/cli/src/modelhubBridge/codex.ts`（L256–L494）与本机 `~/.config/supamec/gateway-home/config.toml`：

```toml
model_catalog_json = "/Users/bytedance/.config/supamec/gateway-home/model-catalog.json"
model = "Aiden/pro-gpt-6-astra"
model_provider = "supamec"

[model_providers.local_gateway]
name = "SupaMec"
wire_api = "responses"
base_url = "http://127.0.0.1:8788/v1"
requires_openai_auth = false

[model_providers.local_gateway.http_headers]
x-openai-actor-authorization = "supamec"

[model_providers.local_gateway.auth]
command = "/bin/cat"
args = ["/Users/bytedance/.local/share/local-gateway/data/gateway/runtime/api-key"]
timeout_ms = 1000
refresh_interval_ms = 0
```

**关键工程细节**：
1. **无静态密钥落盘**：通过 Codex 原生 `[model_providers.local_gateway.auth]`（`command = "/bin/cat"`, `args = [runtimeApiKeyPath]`, `refresh_interval_ms = 0`）按需读取受限 `0600` 运行时密钥文件，网关重启轮换 Key 后无需重写配置。
2. **Actor 标记头**：通过 `http_headers = { "x-openai-actor-authorization" = "supamec" }` 标识非 OpenAI 订阅入口；`requires_openai_auth = false` 绕过 ChatGPT 登录态强校验。
3. **Aiden 上游协议清洗（`providers/aiden.ts` L134–L152）**：Codex 发送请求时可能附带 `context` 或 `reasoning.context` 字段，SupaMec Gateway 在 Aiden Provider 层负责剥离不兼容字段并保留 SSE 队列保活注释（`: smc-queue-keepalive`）。
4. **Provider 生命周期状态机（`providers/types.ts` + `manager.ts`）**：`registered → starting → running ⇄ degraded → stopping → stopped / error / auth_required`，单 Provider 故障隔离，目录采用 `tmp + rename` 原子写盘。

### 1.3 本机实测发现：`Aiden/PRO-GPT-6-Astra` 与 `Aiden/pro-gpt-6-astra` 的关键区别

对本机运行中的 `http://127.0.0.1:8788`（`pid=830`）执行 `/v1/models` 与 `/v1/responses` 实测后发现：

| Catalog Slug | Catalog `display_name` | 实测结果 | 原因 |
| --- | --- | --- | --- |
| `Aiden/PRO-GPT-6-Astra` | `Aiden · PRO-GPT-6-Astra` | 返回错误 `-1028` | 对应旧 ModelHub 映射：`该模型已在modelhub下线，请将模型资源迁移至方舟使用` |
| `Aiden/pro-gpt-6-astra` | `Aiden · Pro-GPT-6-Astra` | **HTTP 200 SSE 流式成功** | 路由到方舟迁移后的真实部署 `deployment-gpt-6-astra-platform-global`（272k context，支持图片与 `low/medium/high/xhigh`） |

> **接入策略**：SupaMec 的 Provider 模块支持用户自由选择网关全部实时模型（从 `/v1/models` + `model-catalog.json` 动态拉取），并在 `local-gateway` Provider 中支持精确模型匹配与「一键探活 / 智能推荐」——当某个自定义大写别名返回 `-1028`（ModelHub 已下线）时自动给出清晰诊断，并默认推荐可联通的 `Aiden/pro-gpt-6-astra`（同时允许任意切换 `Aiden/*`、`Traex/*`、`SupaMec/*`）。

---

## 2. 社区 Provider 架构一手调研

### 2.1 OpenAI Codex CLI (`codex-cli 0.172.0` / `openai/codex`)

- **一手来源**：`developers.openai.com/codex/config-reference`、`config-schema.json`、`app-server`、`github.com/openai/codex`（`codex-rs/app-server`、`codex-rs/responses-api-proxy`、`pull/10157`）。
- **`wire_api = "chat"` 已彻底移除**：`openai/codex#10157`（2026-02）移除 Chat Completions 协议，所有自定义 Provider 必须使用 `wire_api = "responses"`。
- **`[model_providers.<id>]` 核心字段**：`name`、`base_url`、`wire_api`、`env_key`、`http_headers`、`env_http_headers`、`query_params`、`requires_openai_auth`、`model_catalog_url`、`auth`（`command`/`args`/`timeout_ms`/`refresh_interval_ms`）、`gateway_oauth`。
- **隔离与配置叠加**：
  - `CODEX_HOME` 隔离 `config.toml`、`auth.json` 与 `sessions/`。
  - **关键坑点**：`supamec` 此前将 `~/.supamec/codex-home/config.toml` 直接软链到 `~/.codex/config.toml`。一旦需要切换 Provider（如切到 `local-gateway`），软链会导致改写用户真实主配置或无法注入 `model_providers.local_gateway` / `model_catalog_json`！**必须由 Provider 模块在隔离 `CODEX_HOME` 内独立物化（materialize）专属 `config.toml`（非软链）**，而 `auth.json` 仅在 `codex-native` 模式下按需软链。
- **`codex app-server` RPC 切换边界**：
  - `thread/start` 与 `thread/resume` 支持 `model` + `modelProvider`；
  - `turn/start` 仅支持覆盖 `model` 与 `effort`，**不支持切换 `modelProvider`**。
  - 因此切换 Provider 时必须：**重写隔离 `CODEX_HOME/config.toml` + 重启热 `app-server` 进程（或重新初始化新 Provider 会话线程）**；在同一 Provider 内切换模型则可直接通过 `model` 参数秒切。

### 2.2 主流开源 Agent 框架对比

| 项目（一手源码） | 核心 Provider 模式 | 值得 `supamec` 吸收的设计 | 需要规避的反模式 |
| --- | --- | --- | --- |
| **OpenCode** (`anomalyco/opencode` `provider.ts`, `models.ts`) | **Catalog + Driver Registry + Custom Loaders + Fetch 拦截** | 模型目录元数据（上下文、视觉、reasoning）与传输驱动、凭证加载完全解耦；模型统一用 `providerId/modelId` 引用。 | Custom Loader 在 allowlist 过滤前执行导致误加载（`#12407`）。 |
| **Vercel AI SDK** (`vercel/ai` `@ai-sdk/provider`) | **版本化契约 + `ProviderRegistry` + `customProvider` 角色别名** | 业务层（如 `triage`/`investigate`/`code`）只请求逻辑角色或统一 Registry，不硬编码底层供应商和模型名。 | 无版本/schema 校验的松散对象传递。 |
| **Cline & Roo Code** (`cline/cline`, `RooCodeInc/Roo-Code`) | **统一流式 `ApiHandler` + `BaseProvider`** | 统一的探活、模型元数据查询与错误归一化。 | 扁平大一统 `ApiConfiguration` + 静默 fallback 到默认厂商（导致配置写错时悄然打错上游）；必须使用 **Zod 判别联合（Discriminated Union）+ Fail-Closed**。 |
| **Pi** (`badlogic/pi-mono` `api-registry.ts`) | **Wire-API 注册表 + 声明式 `models.json` + `"!cmd"` 动态鉴权** | 明确区分传输协议（`responses` vs `chat`）与 Provider 实例；支持命令式动态凭据。 | 仅按 protocol 当 key 导致多自定义 Provider 冲突（`#2927`），应按 `providerId` 唯一注册。 |
| **Goose** (`block/goose` `providers/base.rs`) | **`ProviderDef` 能力声明 + 声明式 JSON Provider + `AuthMethod`** | 用 `runsOwnToolLoop`、`sessionBound` 显式区分“自带工具循环的 CLI Agent Provider（如 Codex）”与“纯 HTTP 模型 Provider”；声明式自定义 Provider 零代码扩展。 | 多线程并发触发无锁 token 刷新导致竞态（需单飞锁 single-flight）。 |
| **OpenAI `responses-api-proxy`** (`codex-rs/responses-api-proxy`) | **本机 Loopback 代理隔离凭证** | 凭证留在宿主内存或 `0600` 文件中，不暴露到子进程 `env` 或命令行参数；SupaMec Gateway 本身正是这一架构的生产落地！ | 直接把明文 API Key 写进 `config.toml` 或 CLI `-c` 参数。 |

---

## 3. `supamec` 独立可插拔 Provider 模块架构设计

### 3.1 零反向依赖的独立模块目录 (`engine/src/providers/`)

模块严格禁止反向依赖 `twin.ts`、`db.ts`、`sensors/`、`jobs/`，未来可直接抽离为独立 npm 包（`@supamec/providers`）：

```text
engine/src/providers/
  index.ts                  # 统一导出（唯一对外边界）
  types.ts                  # 判别联合配置、ProviderAdapter 接口、ModelDescriptor、CodexLaunchPlan、HealthStatus
  schema.ts                 # Zod 强校验 Schema（Fail-Closed，支持持久化 ~/.supamec/providers.json）
  registry.ts               # ProviderRegistry + ProviderManager（注册、状态管理、模型目录缓存、健康探测、配置持久化）
  codex-materializer.ts     # 独立隔离 CODEX_HOME 配置物化器（绝不改写用户主 ~/.codex/config.toml！）
  adapters/
    codex-native.ts         # 原生本地 Codex Provider（沿用 ~/.codex/auth.json + 官方模型）
    local-gateway.ts          # SupaMec Gateway Codex Provider（自动发现 gateway.pid.json + 0600 api-key + /v1/models + model-catalog.json + 可选自动拉起）
    openai-responses.ts     # 通用自定义 OpenAI Responses 兼容网关 Provider（任意企业/自建网关零代码接入）
```

### 3.2 核心设计要点

1. **三类开箱即用的内置 Provider Adapter（统一实现 `CodexProviderAdapter` 接口）**：
   - **`local-gateway`（SupaMec Gateway Codex）**：
     - 自动探测 `~/.local/share/local-gateway/data/gateway/gateway.pid.json`（校验进程存活）与 `runtime/api-key`；
     - 实时拉取 `GET <baseUrl>/models`（带 `Authorization: Bearer <key>`）并与 `~/.config/supamec/gateway-home/model-catalog.json` 融合，暴露全部 `Aiden/*`、`Traex/*`、`SupaMec/*` 模型（包含 `Aiden/pro-gpt-6-astra` / `Aiden · Pro-GPT-6-Astra` 等）及 `context_window`、`supported_efforts`；
     - 物化隔离 `~/.supamec/codex-home/config.toml`，生成规范的 `[model_providers.local_gateway]` + `http_headers` + `[model_providers.local_gateway.auth]`（`command = "/bin/cat"` 实时读 `runtime/api-key`）+ `model_catalog_json`；
     - 支持端到端探活（`probeModel(modelId)`），直接发最小 `/v1/responses` 请求验证模型是否真实可用（精准识别 `-1028` 下线模型并给出迁移建议）。
   - **`codex-native`（原生 Codex）**：
     - 保持与旧版 100% 兼容：软链 `~/.codex/auth.json`，复制/继承安全的基础设置，不修改 `~/.codex/config.toml`，不污染 `~/.codex/sessions/`。
   - **`custom-responses`（通用 Responses 网关）**：
     - 面向任意第三方或内部自建 Responses 网关（自定义 `base_url`、`env_key` / `auth_command`、`http_headers`、`models`），完全声明式配置即可接入，无需改代码。

2. **运行时热切换（无需重启 `supamec` 引擎）**：
   - 新增 REST API：`GET /api/providers`、`POST /api/providers/select`（切换活跃 Provider + Model）、`POST /api/providers/probe`（实测连通性与模型可用性）、`POST /api/providers/custom`（保存/删除自定义 Responses Provider）。
   - 切换 Provider 时：`ProviderManager` 原子物化 `~/.supamec/codex-home/config.toml` → 更新 `CodexAppServerRuntime` 与 `CodexRunner` 的 `defaultModel` / `defaultModelProvider` → 安全重启热 `app-server` 进程（下一轮对话立即走新 Provider 与模型，零重启引擎！）。
   - 前端在顶部栏与「设置与审计」页面提供直观的 **Provider / 模型选择器 + 实时状态 + 一键探活**。

3. **安全与向后兼容不变式**：
   - **绝不修改 `~/.codex/config.toml`**，绝不把明文 API Key 写入 `config.toml` 或日志。
   - 未显式配置时，若本机检测到活跃的 `local-gateway` 可自动呈现供一键切换，所有现有 37 项测试在默认环境下 100% 零回归。
