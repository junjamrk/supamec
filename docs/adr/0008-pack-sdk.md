# 0008 场景包通过 SDK 声明和使用能力

已采纳。实施阶段为 Phase 3。

场景包直接导入 Core 实现时，移动数据库或启动模块也需要改包。Core 根据包名查找语音等能力，还会遗漏提供同一能力的新包。

`core/sdk/index.ts` 是场景包依赖 Core 的公开入口，提供领域类型、时钟、识别器、工具定义，以及存储、外发和沙箱端口。需要整机启动的 CLI 使用 SDK 的 `bootCore()`。只有组合根 `core/main.ts` 装配内置包并注入动态加载器工厂。

`ScenarioPack` 按渠道、工具、例行任务、语音和 Webhook 拆分能力。消费者查找需要的能力，移除 `uiPanels` 和 `commands` 描述占位。`npm run typecheck` 检查静态导入、动态导入和类型导入的跨界引用。验收覆盖内置包和动态包的安装、工具调用与卸载。[边界检查](../../scripts/check-boundaries.ts) · [0009 CoreContext](0009-core-context.md)
