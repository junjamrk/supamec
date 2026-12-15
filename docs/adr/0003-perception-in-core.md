# 0003 感知随 Core 构建和迁移

已采纳。实施阶段为 Phase 4。

感知引擎与 Core 共享事件、SQLite 数据和通知时序。独立包还维护自己的模型适配器、进程入口和建表逻辑，同一份数据的初始化顺序取决于调用入口。

将感知实现归入 `core/perception/`。Core 负责模型调用和 MCP 服务，独立包的 CLI、MCP 服务、模型适配器、导出文件及包配置随调用方迁移后删除。原 `initPerceptionSchema` 的建表语句进入正式迁移目录，既有库也通过版本迁移升级。[0012 迁移前备份](0012-migration-backups.md)

验收时，Core 的常规测试命令须运行迁入的感知回归和评估。生产代码中的建表、改表语句只由 `core/storage/migrations/` 拥有。流水线及各类状态的所有权分别记在 [0004](0004-loop-ledger.md)、[0005](0005-attention-engine.md)、[0006](0006-perception-pipeline.md) 和 [0007](0007-claims-and-retrieval.md)。
