# 架构整理交接

本次续做以 `b006e55b` 为起点。原交接的五项问题和三项迁移已完成代码修改与隔离验证。下表对应复现和回归入口。真实界面、账号、智能体和渠道仍需机主按[真机验证清单](VERIFICATION.md)走查。

## 五项问题

| 场景 | 现在的行为 | 核对入口 |
|---|---|---|
| 暂存回复和追问 | 同一轮答复优先。前置事项重开、权限收紧、消息更新或过期后，旧答复不能继续自动发送。重启按原渠道查收据，结果不明时交给用户。 | [暂存回复模型](../formal/held-replies/README.md) · [认领和发送](../formal/outbound-send/README.md) · [回执重放](../core/test/recovery-receipts.test.ts) |
| 迟到消息和重新登录 | 已授权的轮询区间跨重启回查。同账号重连后，未读消息按新授权继续处理。连续五次交接失败会显示等待并重试。交接期间改主动程度后使用新设置。 | [阅读模型](../formal/message-reading/README.md) · [消息重放](../core/test/message-reading-model.test.ts) |
| 应用订单和助手派工 | 手动停止或变更权限等在途动作结束。紧急停用和进程退出允许中断，未知结果需核对。单个助手启动失败保留同批其他任务，缺任务记录的助手重启后显示受阻。 | [应用动作](../formal/app-actions/README.md) · [助手派工](../formal/handed-out-work/README.md) |
| 来源删除 | 用虚构词追踪归档和独立副本。删除归档与只由该来源产生的待办、提醒和待发回复。保留已发记录、智能体会话、已发布的自动任务结果及大脑页面中的独立内容。两端均提示这个边界。 | [断开、删除和卸载回归](../core/test/source-disconnect.test.ts) |
| 简报与改稿 | 两端可在「大脑」→「学习动态」确认已读。旧版本或重复确认被拒绝，不改权限或锁定页。确认送达后分开统计采纳和改稿。获准阅读的智能体通过收据比对两版，筛出可复用的会话文风。 | [建议与简报](../core/test/brain-learning.test.ts) · [批准与后续草稿](../core/test/sent-reply-settles.test.ts) |

## 三项迁移

- **智能体连接**。连接卡可管理地址、模型、密钥和思考、阅读、对照用途。Mec、助手和工作流使用 ACP，取消会等待会话中断记录落盘。退出后完成的适配器安装留待下次启动发现。检查[首次连接](../core/test/first-run.test.ts)、[更换连接](../core/test/provider-calls.test.ts)与 [Mec 会话](../core/test/chief-on-acp.test.ts)。
- **Mac 保险库**。用临时钥匙串和旧版代码核对升级、移动整个目录、旧版读写和再次升级。旧版只能读密钥文件时，先按[回退步骤](VAULT-UPGRADE.md)恢复文件。跨机器复制目录还需要迁移钥匙串，数据库降级另需升级前备份。[保险库回归](../core/test/vault.test.ts)
- **结构和依赖**。按[架构说明](ARCHITECTURE.md)定位来源、事项、派工、外发和目录应用。通用契约已归入各自模块，移除内部转发和旧直连依赖。语音包按需加载。[发布包脚本](../clients/supamec-mac/scripts/bundle-core.sh)也会离线准备 Telegram 的内存存储。

## 隔离复查

使用 Node 24。Mac 测试与打包需要 macOS 和 Swift 工具链。Core 测试脚本隔离主目录并关闭外部网络，默认安装验收在临时目录中启动 Core。

```sh
set -e
npm ci
npm ls --depth=0
npm run typecheck
node scripts/verify-migrations.ts
npm run core:test -- --test-concurrency=5 'core/test/**/*.test.ts' clients/supamec-web/web-contracts.test.mjs
bash scripts/acceptance/accept-default.sh
eval "$(sh formal/tools.sh)"
for model in formal/*/check.mjs; do node "$model"; done
npm run app:test -- --jobs 3 --no-parallel
MEC_CODESIGN_IDENTITY=- npm run app:package
codesign --verify --deep --strict dist/SupaMec.app
```

五套 TLA+ 模型共 173 项检查。45 个正常配置应满足约束，128 个故意移除保护的变体应产生指定反例。模型仅覆盖各自 README 中列出的事件和边界，渠道最终送达仍取决于外部服务。[验证技能和覆盖范围](../AGENTS.md)随代码同步更新。

隔离测试跳过需要原生截图程序的 Watch 用例。本地临时签名只检查打包与完整性，发布签名和公证需单独完成。
