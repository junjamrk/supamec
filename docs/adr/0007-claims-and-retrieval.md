# 0007 ClaimsStore 保存事实断言，MemoryRouter 负责检索

已采纳。实施阶段为 Phase 4。

一条事实断言带有来源、所属知识库和有效时间，后续更正可能撤回或取代它。保存两份断言、再分别查询，会把不同版本或不同权限范围内的事实带入同一回答。

以 `kb_claims` 保存事实断言，运行时只由 `ClaimsStore` 读写。迁移遗留的 `situation_claims` 数据，移除 `ClaimsEngine` 的独立写入和 `claims-reconcile` 对旧词表的映射。验收核对旧断言的来源、归属和撤回状态。

`MemoryRouter` 是必需的检索依赖。`DualBrainKB.search/brief` 与 `pageIndex.nav/grep` 只在路由器内部使用。`/api/knowledge` 使用同一检索入口，研究包通过 SDK 获取检索端口。移除 `KnowledgeRepository` 的查询及调用方自选的 SQL 回退，以相同查询验证权限过滤、私有与工作知识库的区分，以及证据引用。[检索回归](../../core/test/memory-router.test.ts) · [0008 Pack SDK](0008-pack-sdk.md)
