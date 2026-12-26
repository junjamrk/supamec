# 可选与退役的组件

[早期设计](design-2026-12/05-design.md)与[复审](design-2026-12/06-review-and-revised-phases.md)记录了当时的取舍。当前入口如下。

| 组件 | 现状 |
|---|---|
| [语音包](../packs/voice/) | 默认关闭。把 `"voice"` 加入配置中的 `packs.enabled` 后，创建该包时才会加载语音模块。 |
| [microVM](../core/runtime/microvm-adapter.ts) | 仅在智能体规格显式要求 `microvm` 沙箱层时选用，依赖 Apple container。 |
| [pty](../core/runtime/pty-adapter.ts) | 供直接驱动的编码界面使用。 |
| [应用市场](APP-DISTRIBUTION.md) | 接受目录应用。第一版应用与旧的本地工作流演示已退役，原记录保存在状态目录的 `retired/` 下。 |
| RSI 与迁移实验 | 保留[历史对照数据](RSI-TRIALS.md)，相关试验脚本已移除。 |
