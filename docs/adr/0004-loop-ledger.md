# 0004 由 UnifiedLoopLedger 管理待办状态

关于待办最终状态的决定已由 [0013 事项账本](0013-matter-state.md) 取代。以下记录原始决定。

同一项承诺可以来自聊天、卡片或语音。若提取器和账本分别更新状态，迟到的事件可能让已完成的待办重新出现。

`UnifiedLoopLedger` 负责待办的创建、去重、状态转换和读取。感知侧的 `LoopsEngine` 提交提取出的候选，语音包通过 `LoopLedgerPort` 提交承诺。原 `OpenLoopsEngine` 包装层并入账本。领域对象 `obligations` 保留来源和业务证据。调用方沿用现有接口，通过账本获得待办状态。

运行时对 `open_loops` 的写入只允许出现在账本实现中。验收用重复事件、稍后提醒、已完成事件和进程重启检查同一待办的标识与最终状态。[升级后待办不变的回归](../../core/test/upgrades.test.ts)
