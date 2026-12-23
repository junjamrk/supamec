# 分身与画布的验收

从仓库根目录运行。方向及状态见[文档 12 第 8 节](../../docs/design-2026-12/12-direction.md#8-顺序与验收)。检查结果放在 [.audit/twin-direction](../../.audit/twin-direction/)，每个单元的 before.patch 是动手前相对 f84341b 的累计补丁。每份说明都同时保留失败、修正和复验。决定见[追加日志](../../.audit/twin-direction.tsv)。

## 运行范围

新检出先按仓库说明安装依赖。专项检查使用 Node 24 和 macOS 的 Swift 工具链。文档中指向 `.audit/` 的记录只保存在本地，复跑会生成单独的输出。

macOS 在临时主目录中运行 Edge 可能反复询问登录钥匙串。隔离验收只启动 Playwright 配套的 Chrome Headless Shell。已有介质时，分别把 `PLAYWRIGHT_CORE` 和 `PLAYWRIGHT_BROWSERS_PATH` 设为包和浏览器缓存的绝对路径。也可以在准备阶段用临时目录获取，两项导出在后面的验收中继续使用。

```bash
tools=$(mktemp -d /tmp/twin-browser.XXXXXXXX)
export PLAYWRIGHT_CORE="$tools/node_modules/playwright-core"
export PLAYWRIGHT_BROWSERS_PATH="$tools/browsers"
(
  cd "$tools" || exit 1
  export HOME="$tools" TMPDIR="$tools"
  npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund playwright-core@1.66.1 &&
    node "$PLAYWRIGHT_CORE/cli.js" install chromium --only-shell
)
bash scripts/twin-direction/run.sh prepare 浏览器 node scripts/twin-direction/browser-check.mjs
```

浏览器检查会核对实际启动的进程。早期回放器会清空环境并指定临时的 `playwright-core`，须在该工具目录用 `PLAYWRIGHT_BROWSERS_PATH=0` 安装同一版本的无界面浏览器。缺少程序时补齐介质，不要重设系统钥匙串。

用 `run.sh` 包住单次检查。它为每条命令新建临时主目录，并保留完整输出和退出码。已有早期重放目录的检出可沿用原启动器，其他检出直接走脚本内的隔离环境。重复运行使用新的文件名。不要把程序路径、真实密钥或账号填进测试数据。测试用的凭据在隔离进程中生成。页面用新的浏览器环境，产品写入只到回环来源。

```bash
bash scripts/twin-direction/run.sh 1.2 五级复查 node scripts/twin-direction/1.2.mjs
bash scripts/twin-direction/1.3-locked-check.sh
bash scripts/twin-direction/2.3-language-check.sh
```

用本轮在临时目录准备的程序包，可将四步验收连跑一次。验收入口只接受 3.3 检查准备的临时介质，包含 Pi、pi-acp、Claude Code、Codex 和 Antigravity 包。它核对 npm 锁文件，先用项目指定的 SDK 构建原生程序并检查钥匙串助手，再验证浏览器。结果表保留每个子进程的退出码和证据路径。原型还保存截图。一次失败不停止其他项。

```bash
bash scripts/twin-direction/accept.sh /tmp/twin-install-packages.XXXXXXXX
```

把占位目录换成实际路径。如果介质已经清理，运行 `bash scripts/twin-direction/3.3-check.sh` 可重新准备并验证。安装检查日志中 `3.3.mjs` 后的第一个参数就是介质路径。准备介质时只下载公开程序及必要依赖，校验锁定版本，不装模型。测试的模型服务在回环地址。需要本机已有的 Node、Mac SDK、浏览器和早期验收工具。与联网服务交互的本人测量单独列在 [2.1](2.1.md)，默认没有启用。

验收最后打印 `本轮 .audit/twin-direction/专项.XXXXXXXX`。把末段目录名传给核对脚本，检查 15 项有没有少跑、重复或退出码不一致，并校验截图。下面第三条只在本人已有 5179 原型服务时使用。只允许该地址的 GET，新建独立浏览器环境，不启停服务。

```bash
bash scripts/twin-direction/run.sh 专项.XXXXXXXX 核对 python3 -B scripts/twin-direction/accept-report.py 专项.XXXXXXXX
bash scripts/twin-direction/run.sh prepare 脚本检查 python3 -B scripts/twin-direction/quality.py
bash scripts/twin-direction/run.sh 4.3/本人入口 三处 node scripts/twin-direction/preview.mjs
```

## 按需复验

| 单元 | 从本目录选用的脚本 | 关键证据 |
|---|---|---|
| 1.1 | `1.1-check.sh`、`1.1-expiry-check.sh` | 单轮输入、随机工作代号、同框资料、撤权和有效期 |
| 1.2 | `1.2-check.sh`、`1.2-consent-check.sh`、`1.2-rapid-check.sh` | 后两个传入临时 Pi 程序路径。看授权、红线、明确批准和回环回执 |
| 1.3 | `1.3-recovery-check.sh`、`1.3-locked-check.sh` | 真实 60 秒、锁定上报、撤回、跨重启和并发 |
| 1.4 | `1.4-check.sh`、`1.4-permissions-check.sh` | 主动开口、回复取消、授权生效时刻 |
| 1.5 | `1.5-check.sh` | 默认署名、逐对话关闭、保存失败、重启 |
| 2.1 | `2.1.mjs`、`2.1-guard.mjs` | 用 run.sh 隔离运行。替身耗时和用量不可推算真实费用 |
| 2.2 | `2.2-check.sh`、`2.2-window-check.sh`、`2.2-batch-check.sh` | 千条零调用、简报、同一窗口和同批引用 |
| 2.3 | `2.3-check.sh`、`2.3-judges-check.sh`、`2.3-language-check.sh` | 办结、撤回、改期、多个候选、没有明确完成 |
| 2.4 | `2.4-check.sh`、`2.4-projection-check.sh` | 空库的提前提醒、办结后静默、行为学习与频率 |
| 3.1 | `3.1-check.sh` | 可传入临时 Pi 和 pi-acp 路径。无参数时获取固定版程序 |
| 3.2 | `3.2-check.sh`、`3.2-partial-check.sh` | 前者可传临时 Pi、Claude Code、Codex 三个入口，无参数时获取固定版程序。后者传入临时 Pi 路径 |
| 3.3 | `3.3-check.sh` | 可传入安装介质目录和该目录下的 agy.tgz，核对产品内安装和打包运行。Codex 订阅沿用它自己的登录目录，不再外套沙盒 |
| 4.1 | `4.1-check.sh` | 线索、依赖、日历、跨应用和删线重放 |
| 4.2 | `4.2-check.sh` | 等待、就绪、改期、冲突、派工与重复请求 |
| 4.3 | `4.3-check.sh` | 与 3.3 传同一组介质参数可同时重跑接入原型。画布用独立的回环页面 |

## 阶段回归

本节复现历史记录，需要本地已有的 `.audit/connect-reading/replay` 和 `.audit/session-model` 目录。最后的索引核对还需要本轮的原始工作树和提交前的累计补丁。前面的专项检查可以独立运行。

`bash scripts/twin-direction/freeze.sh 4` 在独立副本中执行第 4 步完成后的全套回归。末尾数字也可选 1、2 或 3，只用于标识输出目录。脚本使用调用时的检出，不会切换代码版本。测试文件按 G20 分组并行，原生窗口按顺序跑。复跑时保留之前的输出。在输出中的「阶段证据」取 step 后面的编号与子目录，例如 `python3 -B scripts/twin-direction/phase-report.py 4` 核对第一份第四步记录。

旧评分锁、必须保持可见、普通群逐条读、直连模型和个人目录发布均有与当前要求冲突的旧断言。对应脚本保留非零退出码。检查失败时先看每项日志与[第四步说明](../../.audit/twin-direction/step4/阶段说明.md)。独立场景的通过不能替换原表里的失败。

`bash scripts/twin-direction/run.sh prepare 核对 python3 -B scripts/twin-direction/evidence.py` 用临时索引顺序核对补丁、原文件、日志、正式界面和文档。它也会报告非本轮维护的 output 目录在早期快照之间的变化，不会恢复文件。
