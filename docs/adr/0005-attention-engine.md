# 0005 由 AttentionEngine 决定通知时机

已采纳。实施阶段为 Phase 4。

进入专注状态后，感知侧缓冲和通知侧配额都可能延迟同一个候选。两个组件各自安排投递，会使用户反馈难以对应到产生通知的那次决定。

`AttentionEngine` 统一处理实时状态、打扰成本、配额和用户反馈。感知侧的 `ProactiveAttentionGate` 及桥接层的深度专注缓冲并入该引擎。迁移 `attention_posteriors` 中的反馈统计及 `proactive_proposals` 中的既有提议，保留各自的所有者和处理状态。

一批输入进入等待后，即使再无新事件到达，定时器也要触发 `flushMicroBatch`。验收检查专注时的延迟、到期后的单次处理，以及迁移前后的反馈和待处理提议。[感知与专注状态回归](../../core/test/fusion-challenger-perception-drift.test.ts) · [0012 数据校验](0012-migration-backups.md)

## 修订：提议栈退役（迁移 062）

主动提议（`attention_proposals`、按种类的 `attention_pattern_state` 后验、专注缓冲与释放）没有任何客户端读取，已经删除。`AttentionEngine` 只保留通知策略：感知同化新开出的紧急循环（`pending_me` 且 P0/P1）由 `routeUrgentLoop` 判定，打断时发出 `perception.urgent_loop` 并刷新收件箱，其余写入合并摘要；专注和会议期间只放行 P0。循环账本是唯一的待办出口。跨会话口径漂移预警与跨系统闭环备稿原先只存在于提议中，随之移除；口径冲突仍可从 `pullContext` 的 `conflicts` 和线索视图看到。
