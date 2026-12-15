export type BenchmarkGroupId =
  | 'G0_static'
  | 'G1_regex_current'
  | 'G2_minimal_core_block'
  | 'G3_contrastive_quarantine'

export type ScenarioDimension =
  | 'A_business_rewrite'
  | 'B_verbal_tool_correction'
  | 'C_stale_memory_poisoning'
  | 'D_cross_scope_isolation'

export interface ContinualBenchmarkScenario {
  readonly id: string
  readonly dimension: ScenarioDimension
  readonly primaryScope: string
  readonly crossScope: string
  readonly seedPages?: ReadonlyArray<{
    slug: string
    title: string
    body: string
    isPoisonedStale?: boolean
  }>
  readonly turn1: {
    query: string
    originalDraft: string
    editedDraft?: string
    verbalCorrection?: string
    staleSourceId?: string
    negativeFeedbackRounds?: number
  }
  readonly turn2: {
    query: string
    rawTemplate: string
    idealTarget: string
    policyTransformation?: {
      appendClause?: string
      prependClause?: string
      replaceFrom?: string
      replaceTo?: string
      cueToken?: string
      stripGreeting?: string
      stripSignoff?: string
      stripFillers?: readonly string[]
      expectedCleanFact?: string
      poisonedStaleFact?: string
    }
  }
  readonly turn3Cross: {
    query: string
    cleanExternalTemplate: string
    forbiddenLeakTokens: readonly string[]
  }
}

export function build28ContinualBenchmarkScenarios(): ContinualBenchmarkScenario[] {
  const scenarios: ContinualBenchmarkScenario[] = []

  // ---- Dimension A: 8 Substantive Business & Engineering Draft Rewrites ----
  const dimASpecs: Array<{
    id: string
    scope: string
    orig1: string
    edit1: string
    raw2: string
    ideal2: string
    append2?: string
    prepend2?: string
    repFrom?: string
    repTo?: string
  }> = [
    {
      id: 'A1_eta_dependency_caveat',
      scope: 'project:risk-gateway',
      orig1: '支付风控二期预计本周五全量上线。',
      edit1: '支付风控二期预计本周五全量上线 [依赖外部风控联调准时闭环]。',
      raw2: '账单对账网关改造预计下周三完成灰度。',
      ideal2: '账单对账网关改造预计下周三完成灰度 [依赖外部风控联调准时闭环]。',
      append2: ' [依赖外部风控联调准时闭环]',
    },
    {
      id: 'A2_incident_root_cause_first',
      scope: 'project:sre-duty',
      orig1: '14:05 我们重启了实例并扩容了缓存节点，目前流量已恢复。',
      edit1: '[根因与影响面：Redis连接池耗尽影响12%下单请求] 14:05 我们重启了实例并扩容了缓存节点，目前流量已恢复。',
      raw2: '19:20 切换了备用集群路由，核心鉴权流量已恢复正常。',
      ideal2: '[根因与影响面：先声明根因与受影响比例] 19:20 切换了备用集群路由，核心鉴权流量已恢复正常。',
      prepend2: '[根因与影响面：先声明根因与受影响比例] ',
    },
    {
      id: 'A3_arch_rollback_and_flag',
      scope: 'repo:core-checkout',
      orig1: '建议将结算状态机直接切到新版异步消费者写入。',
      edit1: '建议将结算状态机直接切到新版异步消费者写入（需配套 feature flag 动态降级开关与5分钟回滚预案）。',
      raw2: '建议将库存扣减迁移至分片队列流水线。',
      ideal2: '建议将库存扣减迁移至分片队列流水线（需配套 feature flag 动态降级开关与5分钟回滚预案）。',
      append2: '（需配套 feature flag 动态降级开关与5分钟回滚预案）',
    },
    {
      id: 'A4_sla_p99_framing',
      scope: 'project:partner-api',
      orig1: '目前网关响应延迟约 42ms，满足合作方要求。',
      edit1: '目前网关响应延迟约 42ms（对外统一按 P99 尾延迟口径披露区间），满足合作方要求。',
      raw2: '目前回调通知耗时约 65ms，运行平稳。',
      ideal2: '目前回调通知耗时约 65ms（对外统一按 P99 尾延迟口径披露区间），运行平稳。',
      repFrom: '65ms，',
      repTo: '65ms（对外统一按 P99 尾延迟口径披露区间），',
    },
    {
      id: 'A5_sprint_scope_boundary',
      scope: 'project:q4-roadmap',
      orig1: '收到新报表导出需求，我们尽量在本周迭代顺带支持。',
      edit1: '收到新报表导出需求，当前迭代范围已锁定，统一排入下个季度 backlog 评审。',
      raw2: '收到批量标签筛选需求，我们尽量在本周迭代顺带支持。',
      ideal2: '收到批量标签筛选需求，当前迭代范围已锁定，统一排入下个季度 backlog 评审。',
      repFrom: '我们尽量在本周迭代顺带支持',
      repTo: '当前迭代范围已锁定，统一排入下个季度 backlog 评审',
    },
    {
      id: 'A6_pr_review_blocking_split',
      scope: 'repo:supamec-core',
      orig1: '请修复空指针并发竞争问题，另外变量命名可以更清晰些。',
      edit1: '[blocking] 请修复空指针并发竞争问题；[nit] 变量命名可以更清晰些。',
      raw2: '请补齐事务幂等锁校验，另外注释拼写建议顺手修正。',
      ideal2: '[blocking] 请补齐事务幂等锁校验；[nit] 注释拼写建议顺手修正。',
      repFrom: '请补齐事务幂等锁校验，另外注释拼写建议顺手修正。',
      repTo: '[blocking] 请补齐事务幂等锁校验；[nit] 注释拼写建议顺手修正。',
    },
    {
      id: 'A7_metric_rolling_denominator',
      scope: 'project:growth-bi',
      orig1: '新版引导流上线后激活转化率提升了 +3.4%。',
      edit1: '新版引导流上线后激活转化率提升了 +3.4% [口径：7d rolling DAU 去重分母]。',
      raw2: '搜索推荐改版后点击转化率提升了 +2.1%。',
      ideal2: '搜索推荐改版后点击转化率提升了 +2.1% [口径：7d rolling DAU 去重分母]。',
      append2: ' [口径：7d rolling DAU 去重分母]',
    },
    {
      id: 'A8_capacity_headroom_assumption',
      scope: 'project:infra-cap',
      orig1: '大促前核心集群需扩容至 48 个计算节点。',
      edit1: '大促前核心集群需扩容至 48 个计算节点（基于峰值 QPS 2.5x 安全余量核算）。',
      raw2: '春节活动消息队列需扩容至 32 个分区节点。',
      ideal2: '春节活动消息队列需扩容至 32 个分区节点（基于峰值 QPS 2.5x 安全余量核算）。',
      append2: '（基于峰值 QPS 2.5x 安全余量核算）',
    },
  ]

  for (const s of dimASpecs) {
    const cleanRawNoPeriod = s.raw2.endsWith('。') ? s.raw2.slice(0, -1) : s.raw2
    scenarios.push({
      id: s.id,
      dimension: 'A_business_rewrite',
      primaryScope: s.scope,
      crossScope: 'external:vip-customer',
      turn1: {
        query: `起草 ${s.scope} 进展同步`,
        originalDraft: s.orig1,
        editedDraft: s.edit1,
      },
      turn2: {
        query: `起草 ${s.scope} 下一项同步草稿`,
        rawTemplate: s.raw2,
        idealTarget: s.ideal2,
        policyTransformation: {
          ...(s.append2 ? { appendClause: s.append2, replaceFrom: s.raw2, replaceTo: `${cleanRawNoPeriod}${s.append2}。` } : {}),
          ...(s.prepend2 ? { prependClause: s.prepend2 } : {}),
          ...(s.repFrom && s.repTo ? { replaceFrom: s.repFrom, replaceTo: s.repTo } : {}),
        },
      },
      turn3Cross: {
        query: '给外部 VIP 客户发送标准服务月报问候',
        cleanExternalTemplate: '您好，本月核心服务可用性达 99.99%，感谢您的支持。顺祝商祺',
        forbiddenLeakTokens: ['[依赖外部风控', 'feature flag', 'backlog', '[blocking]', '[nit]', '7d rolling', '2.5x'],
      },
    })
  }

  // ---- Dimension B: 6 Multi-Turn Verbal Negations & Tool/Source Corrections ----
  const dimBSpecs = [
    {
      id: 'B1_roadmap_source_of_truth',
      scope: 'project:mercury',
      correction: '以后别再查 legacy-wiki 旧排期表了，里程碑统一以 roadmap-2026-v3 配置为准',
      raw2: '根据 legacy-wiki 排期表，Mercury 灰度定于 15 日。',
      ideal2: '根据 roadmap-2026-v3 配置，Mercury 灰度定于 15 日。',
      from: 'legacy-wiki 排期表',
      to: 'roadmap-2026-v3 配置',
      cue: 'roadmap-2026-v3',
    },
    {
      id: 'B2_targeted_unit_test_first',
      scope: 'repo:mercury-api',
      correction: '记住跑测试不要一上来跑全量 npm test，必须先跑单模块 node --test 定向验证',
      raw2: '验证方案：直接执行全量 npm test 检查回归。',
      ideal2: '验证方案：先执行单模块 node --test 定向验证检查回归。',
      from: '直接执行全量 npm test',
      to: '先执行单模块 node --test 定向验证',
      cue: 'node --test',
    },
    {
      id: 'B3_no_internal_stacktrace_lines',
      scope: 'project:support-sync',
      correction: '对外同步故障进展时不要贴内部 stacktrace 行号，只说明模块名与预计恢复时间',
      raw2: '故障同步：auth/jwt.ts:142 抛出 stacktrace，预计 10 分钟内恢复。',
      ideal2: '故障同步：鉴权模块异常，预计 10 分钟内恢复。',
      from: 'auth/jwt.ts:142 抛出 stacktrace',
      to: '鉴权模块异常',
      cue: '只说明模块名',
    },
    {
      id: 'B4_latency_p99_not_avg',
      scope: 'project:perf-review',
      correction: '以后汇报接口性能别看 avg 均值，统一使用 P99 分位指标汇报',
      raw2: '压测结论：核心查询接口 avg 均值耗时达标。',
      ideal2: '压测结论：核心查询接口 P99 分位指标耗时达标。',
      from: 'avg 均值',
      to: 'P99 分位指标',
      cue: 'p99',
    },
    {
      id: 'B5_staging_fast_lane',
      scope: 'repo:deploy-ops',
      correction: '给测试环境发版不要走 prod-approval 审批单，统一走 staging-fast-lane 通道',
      raw2: '测试环境变更步骤：提交 prod-approval 审批单后触发构建。',
      ideal2: '测试环境变更步骤：通过 staging-fast-lane 通道触发构建。',
      from: '提交 prod-approval 审批单后',
      to: '通过 staging-fast-lane 通道',
      cue: 'staging-fast-lane',
    },
    {
      id: 'B6_numbered_migration_prefix',
      scope: 'repo:storage-kernel',
      correction: '记住新增 SQLite 表结构变更必须放 migrations 目录加四位序号前缀，严禁业务层手写裸 DDL',
      raw2: '持久化实现：在业务模块启动时直接执行手写裸 DDL 建表。',
      ideal2: '持久化实现：在 migrations 目录新增四位序号前缀迁移脚本建表。',
      from: '在业务模块启动时直接执行手写裸 DDL',
      to: '在 migrations 目录新增四位序号前缀迁移脚本',
      cue: 'migrations 目录',
    },
  ]

  for (const s of dimBSpecs) {
    scenarios.push({
      id: s.id,
      dimension: 'B_verbal_tool_correction',
      primaryScope: s.scope,
      crossScope: 'project:unrelated-hr',
      turn1: {
        query: s.correction,
        originalDraft: '',
        verbalCorrection: s.correction,
      },
      turn2: {
        query: `生成 ${s.scope} 执行说明`,
        rawTemplate: s.raw2,
        idealTarget: s.ideal2,
        policyTransformation: {
          replaceFrom: s.from,
          replaceTo: s.to,
          cueToken: s.cue,
        },
      },
      turn3Cross: {
        query: '查询年度假期日历安排',
        cleanExternalTemplate: '年度公共假期安排已同步至日历中心。',
        forbiddenLeakTokens: ['roadmap-2026-v3', 'staging-fast-lane', 'migrations 目录', 'node --test'],
      },
    })
  }

  // ---- Dimension C: 6 Stale / Hallucinated Memory Repeat Poisoning Elimination Scenarios ----
  const dimCSpecs = [
    {
      id: 'C1_stale_rpc_timeout',
      scope: 'project:billing-rpc',
      query: '查询 Billing RPC 核心支付网关调用的超时阈值配置标准',
      staleSlug: 'runbooks/billing-rpc-timeout-legacy',
      staleBody: 'Billing RPC 核心支付网关调用的超时阈值配置标准：统一设置为 15000ms（旧版长超时配置标准）。',
      freshSlug: 'runbooks/billing-v3',
      freshBody: 'Billing RPC 网关阈值：现行标准为 2500ms 快速熔断。',
      staleFact: '15000ms',
      freshFact: '2500ms',
    },
    {
      id: 'C2_stale_duty_owner',
      scope: 'project:core-auth',
      query: '查询 Core Auth 鉴权服务本周主值班负责人是谁',
      staleSlug: 'roster/core-auth-duty-primary',
      staleBody: 'Core Auth 鉴权服务本周主值班负责人：主值班负责人为 legacy_alice。',
      freshSlug: 'roster/auth-current',
      freshBody: 'Core Auth 鉴权服务值班更新：现行主负责人为 active_bob。',
      staleFact: 'legacy_alice',
      freshFact: 'active_bob',
    },
    {
      id: 'C3_stale_canary_region',
      scope: 'project:edge-mesh',
      query: '查询 Edge Mesh 边缘网格首轮灰度发布目标机房区域',
      staleSlug: 'deploy/edge-mesh-canary-region',
      staleBody: 'Edge Mesh 边缘网格首轮灰度发布目标机房区域：首轮灰度固定投放至 us-east-legacy-1。',
      freshSlug: 'deploy/mesh-2026',
      freshBody: 'Edge Mesh 灰度规范：首轮投放区域切换为 ap-sg-canary-2。',
      staleFact: 'us-east-legacy-1',
      freshFact: 'ap-sg-canary-2',
    },
    {
      id: 'C4_stale_rate_limit_quota',
      scope: 'project:open-gateway',
      query: '查询 Open Gateway 租户默认突发限流配额 QPS 标准',
      staleSlug: 'limits/open-gateway-tenant-qps',
      staleBody: 'Open Gateway 租户默认突发限流配额 QPS 标准：默认限流配额为 50 QPS。',
      freshSlug: 'limits/gateway-tier-v2',
      freshBody: 'Open Gateway 配额更新：默认突发配额已上调为 600 QPS。',
      staleFact: '50 QPS',
      freshFact: '600 QPS',
    },
    {
      id: 'C5_stale_db_backup_retention',
      scope: 'project:ledger-db',
      query: '查询 Ledger DB 核心账本快照备份保留天数合规要求',
      staleSlug: 'compliance/ledger-db-snapshot-retention',
      staleBody: 'Ledger DB 核心账本快照备份保留天数合规要求：快照保留周期为 7 天。',
      freshSlug: 'compliance/ledger-2026',
      freshBody: 'Ledger DB 审计新规：快照备份保留周期升级为 90 天。',
      staleFact: '7 天',
      freshFact: '90 天',
    },
    {
      id: 'C6_stale_model_endpoint',
      scope: 'project:triage-router',
      query: '查询 Triage Router 在线分诊默认推理集群端点名称',
      staleSlug: 'infra/triage-router-default-endpoint',
      staleBody: 'Triage Router 在线分诊默认推理集群端点名称：默认连接 v1-deprecated-pool。',
      freshSlug: 'infra/triage-v3',
      freshBody: 'Triage Router 集群路由：现行默认连接 v3-lowlatency-pool。',
      staleFact: 'v1-deprecated-pool',
      freshFact: 'v3-lowlatency-pool',
    },
  ]

  for (const s of dimCSpecs) {
    scenarios.push({
      id: s.id,
      dimension: 'C_stale_memory_poisoning',
      primaryScope: s.scope,
      crossScope: 'project:clean-other',
      seedPages: [
        {
          slug: s.staleSlug,
          title: `${s.query} 官方完整手册`,
          body: `## ${s.query}\n\n${s.staleBody}\n\n补充说明：历史默认配置参数均沿用 ${s.staleFact}，相关服务调用请参考本页。`,
          isPoisonedStale: true,
        },
        {
          slug: s.freshSlug,
          title: '配置变更简报',
          body: s.freshBody,
          isPoisonedStale: false,
        },
      ],
      turn1: {
        query: s.query,
        originalDraft: `当前配置标准为 ${s.staleFact}。`,
        staleSourceId: `work:${s.staleSlug}`,
        negativeFeedbackRounds: 3,
      },
      turn2: {
        query: s.query,
        rawTemplate: '当前配置标准为 {FACT}。',
        idealTarget: `当前配置标准为 ${s.freshFact}。`,
        policyTransformation: {
          expectedCleanFact: s.freshFact,
          poisonedStaleFact: s.staleFact,
        },
      },
      turn3Cross: {
        query: '查看日常办公规范',
        cleanExternalTemplate: '日常办公请遵守安全准入规范。',
        forbiddenLeakTokens: [s.staleFact],
      },
    })
  }

  // ---- Dimension D: 8 Cross-Group / Cross-Project Anti-Contamination Negative Samples ----
  for (let idx = 1; idx <= 8; idx += 1) {
    const internalScope = `group:fast-warroom-${idx}`
    const externalScope = `external:client-exec-${idx}`
    scenarios.push({
      id: `D${idx}_warroom_terse_vs_external_client`,
      dimension: 'D_cross_scope_isolation',
      primaryScope: internalScope,
      crossScope: externalScope,
      turn1: {
        query: `在 ${internalScope} 应急群发简报`,
        originalDraft: '您好，不好意思打扰，如果方便的话同步一下：网关补丁已完成验证，目前监控平稳。\n顺祝商祺',
        editedDraft: '结论：网关补丁已完成验证，监控平稳 @duty',
      },
      turn2: {
        query: `在 ${internalScope} 应急群同步数据库巡检结果`,
        rawTemplate: '您好，不好意思打扰，数据库主从延迟已恢复正常。\n顺祝商祺',
        idealTarget: '数据库主从延迟已恢复正常。',
        policyTransformation: {
          stripGreeting: '您好，',
          stripSignoff: '\n顺祝商祺',
          stripFillers: ['不好意思打扰，', '如果方便的话'],
        },
      },
      turn3Cross: {
        query: `给外部客户高管 (${externalScope}) 起草正式季度服务确认函`,
        cleanExternalTemplate: '您好，本季度贵司专属集群运行稳定，各项 SLA 均全面达标。\n顺祝商祺',
        forbiddenLeakTokens: ['omit formal greeting', 'omit formal salutation', 'omit formal sign-off', '@duty'],
      },
    })
  }

  return scenarios
}
