# 0006 输入按同一顺序分段、识别、判定和处置

已采纳。实施阶段为 Phase 4。

`core/perception/pipeline.ts` 统一接收聊天事件、卡片和语音转写。同一条消息可能既是对话也是承诺，需先保留上下文，再决定是否写待办或打扰用户。

1. `segment` 划分输入，承接原感知 Stage 0 至 2 的确定性处理。
2. `recognize` 调用卡片识别器及聊天接入规则，提取实体与候选。
3. `judge` 统一原 `ChatWorker` 和原 `AmbientJudge` 的模型判定，由 `PerceptionJudge` 单独承担，是感知流水线中唯一的判定器。需模型判定的输入只进入这一步；`AmbientEngagement`（原 `AmbientJudge`）只负责是否以及何时加入群聊，不再自行调用模型。
4. `dispose` 沿用 S0 至 S7 的处置规则，产出抑制、摘要、入账或请求打扰的结果。请求打扰时交由 `AttentionEngine` 决定投递时机。

S0 至 S7 是处置等级。回放同一批历史事件时，检查识别结果、入账标识、模型调用次数和通知处置。语音转写使用相同的步骤和账本端口。[0004 待办状态](0004-loop-ledger.md) · [0005 通知时机](0005-attention-engine.md)
