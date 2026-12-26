# 0013 由事项账本决定待办状态

已采纳。取代 [0004](0004-loop-ledger.md) 中有关待办最终状态的决定。

一件事可能来自多个会话、提醒和自动任务。若每个入口各自判断是否已经办结，来源断开或旧提醒重新出现时，已办结的事项可能再次进入待办，或者让失效的答复发出去。

[UnifiedMatterLedger](../../core/personal/matters.ts) 管理 `matters` 的状态、来源证据、依赖和重开。[个人账本](../../core/personal/ledger.ts) 与[界面投影](../../core/personal/matters-projection.ts) 使用该状态。原始行提供文字、历史和来源证明。旧循环记录与领域数据保留各自的职能。

- 断开一个来源时，其他来源仍能证明的事项继续存在。只剩被移除来源的提醒与待发回复一并处理。
- 发送回执证明消息已发出。是否办结取决于答复与所欠事项的关系。用户可以撤销办结。
- 前置事项重开、对话有新消息或权限收紧时，暂存答复在交给渠道前需要重新检查。

验证见[事项升级](../../core/test/matters-upgrade.test.ts)、[发送后办结](../../core/test/sent-reply-settles.test.ts)与[暂存答复模型](../../formal/held-replies/README.md)。
