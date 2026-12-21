# 应用签名、分发和回滚

开发者签发应用，工作区管理员同步候选版本，所有者在[应用市场](APP-MARKET.md)复核并批准。三步可以由同一个人完成。整个流程可以离线运行，不依赖 IM。

- `publisher` 是 Ed25519 公钥的 SHA-256 指纹，按 SPKI DER 编码计算。首次使用前，请从可信渠道独立核对公钥或指纹。`author` 是清单中的自述。
- `digest` 标识待批准的确切内容。对应用，它是宿主校验并规范化清单后计算的 SHA-256。对适配器，它是单文件原始字节的 SHA-256。
- `sync` 和 `rollback` 只改候选目录及签名缓存，保留现有安装快照、启停状态和观测日志。即使签名有效，安装、升级和降级仍需所有者确认。应用无法声明可执行入口、工具权限或下载地址。

## 在本机试用

在仓库根目录使用 Node.js 24 或更高版本。以下示例只写入临时目录。需要对接已有 Core 时，将 `state` 指向该工作区的状态目录。

```sh
tool=scripts/app-distribution.mjs
work="$(mktemp -d)"
state="$work/state"
sed 's/"build-watch"/"lab-watch"/g' apps/catalog/build-watch.json > "$work/app.json"

node "$tool" keygen "$work/dev"
node "$tool" pack "$work/app.json" "$work/dev.key" "$work/package.json"
node "$tool" verify "$work/package.json" "$work/dev.pub"

node "$tool" publish "$work/app.json" "$work/dev.key" "$work/repo"
node "$tool" sync "$state" "$work/repo/lab-watch/latest.json" "$work/dev.pub" lab-watch
```

`keygen` 生成仅所有者可读写的 `.key` 私钥和 `.pub` 公钥。私钥单独保管，不应放入仓库或应用。新建密钥和单独打包均拒绝覆盖已有文件。只需要传递一个离线包时，可以直接将 `pack` 的输出交给 `sync`。

`publish` 校验清单、签名并在本地静态仓库写入 `<id>/<version>.json`、`<id>/latest.json` 和 `<id>/publisher.pub`。同一应用首次发布时固定公钥，同版本只能重复发布相同内容。正式对外提供时，只向已获授权的静态文件服务分发仓库内的公开文件。CLI 不上传文件，也不会从远程仓库自动导入公钥。

## 从 HTTPS 同步

```sh
url=https://market.example.org/lab-watch/latest.json
node "$tool" verify "$url" "$work/dev.pub"
node "$tool" sync "$state" "$url" "$work/dev.pub" lab-watch
```

将示例地址替换成受信任的实际地址。远程同步必须指定预期应用 ID，防止同一发布者的其他应用被替换进来。客户端只接受默认端口的 HTTPS 域名，校验服务器证书和主机名，在实际建立连接时检查 DNS 结果，拒绝私网和回环地址、URL 身份凭据、重定向及压缩响应。单次下载上限 96 KiB，超时 8 秒。下载后先验签和校验清单，再写入目录。

工作区首次同步会把经确认的公钥固定在 `<state>/apps/releases/<id>/publisher.pub`，并保存各版本的签名包。只有已验证的应用清单会进入 `<state>/apps/catalog/<id>.json`。市场读取这类候选清单时重新比对签名缓存和内容，校验失败就忽略候选版本。发行包内置 ID 以及已有的未托管本地清单受到保护。未签名本地清单仍可单独使用，市场不会为其提供发布者指纹。

## 测试升级和回滚

```sh
sed 's/"1.0.0"/"1.1.0"/' "$work/app.json" > "$work/v2.json"
node "$tool" publish "$work/v2.json" "$work/dev.key" "$work/repo"
node "$tool" sync "$state" "$work/repo/lab-watch/latest.json" "$work/dev.pub" lab-watch
node "$tool" rollback "$state" lab-watch 1.0.0 "$work/dev.pub"
```

实际操作时，在每次切换后刷新市场，复核版本、内容、权限和专家任务，再确认安装或更新。每份授权固定到已审核的摘要。候选清单变化会让旧的批准请求失效。

版本采用三段非负十进制数字，每段最多六位，除零本身外不得带前导零。普通同步拒绝低于本地已见最高版本的包。回滚只能选择此前同步过、签名完整且低于当前候选的版本。回滚后仍保留最高版本记录，恢复时可再次同步该版本或更新版本。回滚清单不会回退业务数据或撤销已执行的工作。

本机状态目录和开发者仓库应由可信操作系统账号管理。首次获取版本时，签名无法证明其为最新版本。这里没有中心化的密钥轮换、撤销或防冻结服务。若进程在写入期间异常退出，先确认没有其他发布或同步进程，核对目录内公钥与版本记录，再清理遗留的 `.publishing` 锁并重试。

## 独立验收可执行适配器

应用市场只分发声明式应用。开发者可用独立命令测试已人工审阅的单文件 Node.js MCP 适配器。以下步骤需要本机支持现有受限 MCP 运行环境。

```sh
node "$tool" sandbox-check
node "$tool" pack-adapter ./adapter.mjs "$work/dev.key" "$work/adapter.json"
node "$tool" verify "$work/adapter.json" "$work/dev.pub"
node "$tool" check-adapter "$work/adapter.json" "$work/dev.pub" "$APPROVED_SHA256"
```

`APPROVED_SHA256` 须由审阅者独立确认，例如复核源代码后对该文件运行 `shasum -a 256 ./adapter.mjs`。禁止直接将未知包自报的摘要用作批准依据。验收只接受本地包，校验公钥和摘要后重新执行沙箱探针。探针要求允许读取指定文件，拒绝读取模拟私有目录、写入工作区及连接本机监听端口。

- macOS 使用 Seatbelt，Linux 使用可用的 Bubblewrap 和沙箱内可访问的 Node 运行时。缺少隔离能力或探针失败时拒绝启动。
- 适配器在新的临时目录中启动，不继承宿主密钥、代理、真实日志或工作区。额外启用 Node 权限限制，仅读取已批准的文件，禁用原生扩展及子进程权限。
- 仅执行 MCP 初始化与工具枚举。要求支持项目 SDK 当前协议，单页最多 32 个工具，返回工具名称。整个握手限时 4 秒，标准输出和错误合计上限 32 KiB，V8 老生代上限 32 MiB。该内存参数无法限制整个进程占用。
- 不调用工具、不写入 MCP 配置、不安装可执行程序。探针和握手通过仅证明当前环境中的这些检查通过，不能代替代码审核。

## 格式与验证

`supamec.release.v1` 封包有四个字段，分别为 `protocol`、`kind`、`body`、`signature`。`kind` 可为 `app` 或 `mcp-check`。`body` 使用无填充 base64url，解码后最大 64 KiB。Ed25519 签名覆盖 UTF-8 编码的 `supamec.release.v1\n<kind>\n<body>`，末尾没有换行，签名同样采用无填充 base64url。应用正文使用 [catalogScenarioSchema](../core/extensions/scenario-manifest.ts) 解析后的紧凑 JSON，适配器正文保留原始字节。

```sh
node --test core/test/app-distribution.test.ts core/test/app-market.test.ts
```

[回归测试](../core/test/app-distribution.test.ts)使用临时密钥、独立工作区和本机 TLS 服务。远程测试只在测试代码中替换目标地址和临时证书信任根。测试不依赖公网仓库或真实账号。部署前应在目标机器执行 `sandbox-check`。
