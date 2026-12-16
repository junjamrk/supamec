# 冻结的组件

设计（[05-design.md](design-2026-12/05-design.md) §6）把这些列为"删除或冻结"。复审（[06-review-and-revised-phases.md](design-2026-12/06-review-and-revised-phases.md) 第 5 点）改为**冻结，不删除**：本地工作流是学习循环唯一的实时调用方，pty 适配器是可直接驱动的编码界面所必需的。

冻结的含义：代码保留、不再投入；不在默认路径上，不出现在面向用户的默认界面或市场里；需要时可以显式重新启用。

| 组件 | 状态 | 怎么重新启用 |
|---|---|---|
| 语音包 `packs/voice` | 默认不启用；Mac 端的语音采集卡片只在启用后显示 | 在 `~/.mec/config.json` 的 `packs.enabled` 里加入 `"voice"` |
| microVM 运行时 `core/runtime/microvm-adapter.ts` | 只在 Agent 规格显式要求 `microvm` 沙箱层时使用，默认沙箱不经过它 | 在 Agent 规格里设置 `sandboxTier: "microvm"`（需要 Apple container） |
| 比特币纸面交易演示 `apps/bitcoin-paper` | 清单移到 `apps/archive/`，不再出现在内置应用市场 | `npm run showcase:bitcoin` 仍可离线运行；需要上架时把清单移回 `apps/catalog/` |
| RSI 与迁移实验 `scripts/rsi-*`、`scripts/transfer/`、`core/tools/eval/local-rsi-trial.ts` | 研究存档，见 [RSI-TRIALS.md](RSI-TRIALS.md)、[VERIFIED-TRANSFER.md](VERIFIED-TRANSFER.md) | 按各文档的命令直接运行 |

**保留且未冻结：**
- pty 适配器：可直接驱动的编码界面需要它（复审第 5 点）。
- 本地工作流（`apps/catalog/` 里的 build-watch、ci-repair、ci-triage、commitment-audit）：学习器的回归与实时调用方。
- 应用市场：Slack、Telegram 等连接器通过它上架。
