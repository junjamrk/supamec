# 0002 产品使用 SupaMec，协议使用 mec

已采纳。Phase 1 实施。

应用对用户显示为 SupaMec。Core 与原生客户端发送 `MEC_*` 环境变量和 `X-MEC-*` 请求头，状态目录使用 `~/.mec`。仓库内调用方同步切换，避免不同入口使用不同的令牌或状态库。

Core 在 `legacy-compat.ts` 归一化上一版的 `AIU_*` 环境变量，以及鉴权、MCP 和 Webhook 的 `x-aiu-*` 请求头。输入兼容保留一个版本。新旧输入并存时采用新值，每个进程只发一次弃用警告。外部提供方 `aiu-gateway`、其环境契约及目录 `~/.local/share/aiu`、`~/.codex/aiu-app-home` 继续沿用提供方命名。[兼容入口](../../core/bootstrap/legacy-compat.ts) · [协议兼容测试](../../core/test/legacy-compat.test.ts)

磁盘上的历史 Ref 也可能是主键。解码时将 `platform: 'aiu'` 解释为 `mec`，保留原有标识之间的关联。旧工作树根 `.aiu-worktrees` 迁到 `.mec-worktrees`，修复 Git 注册后，原来的配置和会话仍可引用同一 checkout。遇到目录归属冲突时保留两个目录并报告冲突。[路径与 Ref 迁移测试](../../core/test/worktree-ref-migration.test.ts)
