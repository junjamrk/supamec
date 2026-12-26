# 开发 SupaMec Core

Core 使用 Node.js 24 及以上版本直接运行 TypeScript，以 SQLite 保存本机状态。以下命令在仓库根目录执行。初次检出先运行 `npm ci`。

## 运行与定位

```sh
npm run core:init -- --dry-run
npm run core:start -- --profile minimal --observe-only --port 8766
```

初始化预览列出工具探测结果和建议配置。`core:start` 在前台运行。启动成功后会输出 JSON，其中 `url`、`dbPath`、`observeOnly` 和 `writeEnabled` 分别表示监听地址、实际数据库和外发状态。按 Ctrl-C 结束本次运行。可以用 `--state-dir` 指定独立目录或用 `--config` 加载配置。

| 入口 | 用途 |
| --- | --- |
| [main.ts](main.ts) | 组装 Core、读取启动配置和处理退出信号 |
| [bootstrap/](bootstrap/) | 连接运行时、各服务和 HTTP 接口 |
| [storage/migrations/](storage/migrations/) | 按版本更新 SQLite 结构和数据 |
| [test/](test/) | Core 回归测试、架构不变量及重放夹具 |
| [外部来源插件示例](../packs/templates/artifact-source/index.mjs) | 从本机工单日志接入数据。[签名与授权](../docs/APP-DISTRIBUTION.md) |

默认状态目录为 `~/.mec`，包括 `config.json`、`super-agent.sqlite` 和 `api-token`。有关服务职责和数据所有权，见[架构说明](../docs/ARCHITECTURE.md)。

## 验证改动

```sh
npm run core:typecheck
node --test core/test/arch-invariants.test.ts
npm run core:test
```

单个文件可用 `node --test core/test/source-delivery.test.ts` 运行。Core 和 Mac 一起改动时，再执行 `npm run app:swift-build` 和 `npm run app:test`。完整 Core 测试包含回环 HTTP、Unix socket 和平台沙箱测试，需要本机允许这些操作。

有待执行的 SQLite 迁移时，Core 先备份文件数据库。用仓库夹具验证迁移前后原表行数、外键完整性及重复迁移的结果，执行下列命令。要验证另一个数据库，可在命令后附上已授权的只读副本路径。脚本在临时目录内执行迁移。

```sh
node scripts/verify-migrations.ts
```

## 生成 launchd 配置

在仓库根目录生成本机路径对应的 plist 并检查格式。生成器只输出配置文件。安装时使用的状态目录需预先有 `logs/` 子目录。模板将标准输出和错误日志写到那里。

```sh
plist_dir=$(mktemp -d)
python3 launchd/render-plist.py --output "$plist_dir/com.supamec.engine.plist"
plutil -lint "$plist_dir/com.supamec.engine.plist"
```
