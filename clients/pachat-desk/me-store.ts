/* Super Agent "我" Asset Store (Meta Muse + xAI Grok Bot converged model)
 * Modules: Pages & Files, Routines (with 7-day dry-run), Skills & Agents,
 *          Apps & Connectors (3-tier off/read/interact), Memory & Knowledge (Identity/Soul/Memory.md),
 *          and Settings Vault (zero-exposure credentials).
 */

export type ConnectorLevel = 'off' | 'read' | 'interact'

export interface LivePage {
  id: string
  title: string
  subtitle: string
  kind: 'tracker' | 'briefing' | 'report' | 'custom'
  pinned: boolean
  autoRefresh: string
  updatedAt: number
  summary: string
  sections: Array<{ heading: string; bullets: string[] }>
  sourceLabel: string
}

export interface LibraryFile {
  id: string
  name: string
  folder: string
  kind: 'doc' | 'spec' | 'data' | 'note'
  sizeLabel: string
  host: string
  updatedAt: number
  preview: string
}

export interface RoutineRunLog {
  id: string
  at: number
  durationMs: number
  status: 'ok' | 'skipped'
  summary: string
}

export interface SuperRoutine {
  id: string
  name: string
  triggerKind: 'schedule' | 'event'
  triggerLabel: string
  runtimeId: string
  enabled: boolean
  description: string
  instruction: string
  dryRunSample: {
    scanned: number
    matched: number
    examples: string[]
  }
  runs: RoutineRunLog[]
}

export interface SuperSkill {
  id: string
  command: string
  name: string
  summary: string
  enabled: boolean
  usageCount: number
  source: string
  markdown: string
}

export interface SuperConnector {
  id: string
  name: string
  category: string
  desc: string
  level: ConnectorLevel
  maxLevel: ConnectorLevel
  lockReason?: string
  statusText: string
  accountHint: string
  glyph: string
  tint: string
}

export interface MemorySentence {
  id: string
  section: 'rhythm' | 'focus' | 'style'
  text: string
  source: string
  updatedAt: number
}

export interface VaultSecret {
  id: string
  name: string
  kind: 'ssh' | 'sso' | 'token' | 'session'
  masked: string
  scope: string
  lastUsedAt: number
  expiresLabel: string
}

export interface SuperProfile {
  name: string
  title: string
  role: string
  rhythm: string
  timezone: string
  avatarKind: 'mono' | 'preset' | 'data'
  avatarText: string
  avatarColor: string
  avatarPreset?: 'aurora' | 'mint' | 'dusk' | 'slate'
  avatarDataUrl?: string
  assistantName: string
  assistantRole: string
  assistantAvatarKind: 'asset' | 'data'
  assistantAvatarAsset: 'hermes' | 'codex' | 'claude' | 'manus' | 'chatgpt'
  assistantAvatarDataUrl?: string
  pauseMemory: boolean
  lastOrganizedAt: number
}

export interface SuperMeState {
  profile: SuperProfile
  pages: LivePage[]
  files: LibraryFile[]
  routines: SuperRoutine[]
  skills: SuperSkill[]
  connectors: SuperConnector[]
  memorySentences: MemorySentence[]
  filesMd: {
    'Identity.md': string
    'Soul.md': string
    'Memory.md': string
  }
  vault: VaultSecret[]
}

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

export function rebuildIdentityMarkdown(p: SuperProfile): string {
  const avatarDesc =
    p.avatarKind === 'data' ? '自定义上传头像' :
    p.avatarKind === 'preset' ? `渐变预设 (${p.avatarPreset || 'aurora'})` :
    `单字头像「${p.avatarText}」(${p.avatarColor})`
  const paAvatarDesc =
    p.assistantAvatarKind === 'data' ? '自定义上传头像' : `内置形象 (${p.assistantAvatarAsset})`
  return [
    '# Identity.md',
    '',
    `- 称呼: ${p.name}（${p.role}）`,
    `- 空间标题: ${p.title}`,
    `- 个人头像: ${avatarDesc}`,
    `- 助手名称: ${p.assistantName}（${p.assistantRole}）`,
    `- 助手头像: ${paAvatarDesc}`,
    `- 时区: ${p.timezone}`,
    `- 深度工作时段: ${p.rhythm}`,
    '- 简报窗口: 08:30 早报 / 19:00 晚报',
    '',
  ].join('\n')
}

export function rebuildMemoryMarkdown(sentences: MemorySentence[]): string {
  const groups: Array<{ key: MemorySentence['section']; heading: string }> = [
    { key: 'rhythm', heading: '身份与节奏' },
    { key: 'focus', heading: '当前重心' },
    { key: 'style', heading: '沟通与偏好' },
  ]
  const out: string[] = [
    '# Memory.md',
    '',
    '<!-- 后台夜间自动整理，可直接编辑或通过对话增删；真实业务口径由 Core 签名版本锁定 -->',
    '',
  ]
  for (const g of groups) {
    const items = sentences.filter((s) => s.section === g.key)
    if (!items.length) continue
    out.push(`## ${g.heading}`)
    for (const it of items) {
      out.push(`- ${it.text}`)
    }
    out.push('')
  }
  return out.join('\n').trimEnd() + '\n'
}

export function createInitialSuperMeState(now = Date.now()): SuperMeState {
  const memorySentences: MemorySentence[] = [
    {
      id: 'ms_1',
      section: 'rhythm',
      text: '担任研发平台技术负责人，每天 09:30 至 12:00 为深度工作时段，非阻塞事项汇总到 12:15 或晚报处理。',
      source: '初始设定',
      updatedAt: now - 5 * DAY,
    },
    {
      id: 'ms_2',
      section: 'rhythm',
      text: '后端核心仓 backend-core 托管在远程开发机 devbox-bj-02，涉及重试与并发改动优先执行 go test -race。',
      source: '昨晚自动整理 · sess_mr17_bj02',
      updatedAt: now - 8 * HOUR,
    },
    {
      id: 'ms_3',
      section: 'focus',
      text: '本周最高优先级是推进发布 A 灰度与 MR!17 安全合入，审批单 APR_801 须等 MR!17 评审完成后再处理。',
      source: '昨晚自动整理 · 幕僚台',
      updatedAt: now - 6 * HOUR,
    },
    {
      id: 'ms_4',
      section: 'focus',
      text: '正在推进 Pachat Core 纯 SwiftUI 桌面端与 ACP 协议接入，Web 原型用于快速验证交互手感。',
      source: '昨晚自动整理 · 对话沉淀',
      updatedAt: now - 1 * DAY,
    },
    {
      id: 'ms_5',
      section: 'style',
      text: '对外回复与周报习惯先给 1 句明确结论，再列关键风险与截止时间，避免空洞套话与装饰性表情。',
      source: '对话指令',
      updatedAt: now - 4 * DAY,
    },
    {
      id: 'ms_6',
      section: 'style',
      text: '小林发送周报核对后常在 10 分钟内补发 v2 数据表链接，起草前优先确认是否为最新版本。',
      source: '自动观察 · 飞书会话',
      updatedAt: now - 2 * DAY,
    },
  ]

  const profile: SuperProfile = {
    name: '我',
    title: '我的 Super Agent',
    role: '技术负责人 · 研发平台',
    rhythm: '09:30 - 12:00',
    timezone: 'Asia/Shanghai (UTC+8)',
    avatarKind: 'mono',
    avatarText: '我',
    avatarColor: '#17634e',
    avatarPreset: 'aurora',
    assistantName: 'Personal Agent',
    assistantRole: '幕僚长与任务路由器',
    assistantAvatarKind: 'asset',
    assistantAvatarAsset: 'hermes',
    pauseMemory: false,
    lastOrganizedAt: now - 8 * HOUR,
  }

  return {
    profile,
    pages: [
      {
        id: 'page_release_a',
        title: '发布 A 实时追踪页',
        subtitle: '由 Routine 与本机 Core 自动刷新 · 固定工作页',
        kind: 'tracker',
        pinned: true,
        autoRefresh: '每 30 分钟及飞书/MR 变更时刷新',
        updatedAt: now - 4 * MIN,
        summary: '聚合发布 A 窗口内的待审代码、未结飞书请求、条件审批门禁与开发机活跃 Session，结论不再埋在聊天记录里。',
        sections: [
          {
            heading: '关键依赖链',
            bullets: [
              '前置关卡 demo/work!17（pkg/retry 超时重试上限）正在 devbox-bj-02 等待单测审批。',
              '审批单 APR_801 建议挂条件 Watch，待 MR!17 通过后自动唤醒拍板。',
              '小林的两条数据口径请求已自动合并为 1 份草稿，节省重复沟通。',
            ],
          },
          {
            heading: '已核验风险',
            bullets: [
              'MaxRetries == 0 时需要明确兜底上限为 3 次，避免重试风暴。',
              '若聊天中出现新版数据表链接，相关草稿与 Turn 会自动锁死提示复核。',
            ],
          },
        ],
        sourceLabel: 'Core 实时账本 + bj02:codex',
      },
      {
        id: 'page_daily_brief',
        title: '每日早晚报 · 活刊',
        subtitle: '每天 08:30 / 19:00 自动归档',
        kind: 'briefing',
        pinned: true,
        autoRefresh: '每日 08:30 与 19:00',
        updatedAt: now - 52 * MIN,
        summary: '将跨飞书、审批与代码仓的新增、升级与自动完结事项沉淀为安静的封刊读本，可随时展开全屏阅读器。',
        sections: [
          {
            heading: '阅读约定',
            bullets: [
              '仅收录需要你知情或拍板的高信号变化，低优静默项折入尾注。',
              '支持一键把非紧急事项推迟到晚报窗口，保护上午深度工作。',
            ],
          },
        ],
        sourceLabel: 'Core /api/briefings',
      },
      {
        id: 'page_mr17_report',
        title: 'MR!17 边界与重试复核页',
        subtitle: '来自 devbox-bj-02 · wt/mr-17-retry',
        kind: 'report',
        pinned: false,
        autoRefresh: '新 commit 推送时更新',
        updatedAt: now - 19 * MIN,
        summary: '针对 backend-core/pkg/retry 的改动摘要、边界断言检查与竞态测试状态，审批放行后自动回填最新测试报告。',
        sections: [
          {
            heading: '改动范围 (+14 -2)',
            bullets: [
              'pkg/retry/client.go 补齐默认最大重试次数兜底与退避抖动保护。',
              'pkg/retry/client_test.go 新增 MaxRetries 边界用例，待执行 -race 校验。',
            ],
          },
        ],
        sourceLabel: 'Session sess_mr17_bj02',
      },
    ],
    files: [
      {
        id: 'file_release_checklist',
        name: 'release-a-checklist.md',
        folder: '发布 A',
        kind: 'doc',
        sizeLabel: '4.2 KB',
        host: '本机共享区',
        updatedAt: now - 2 * HOUR,
        preview: '# 发布 A 灰度检查清单\n\n1. MR!17 补齐重试上限断言并通过 go test -race\n2. 核对小林最新 v2 周报口径\n3. 确认灰度回滚开关与值班联系人\n4. 审批单 APR_801 由本人最终确认放行',
      },
      {
        id: 'file_acp_contract',
        name: 'acp-runtime-notes.md',
        folder: '架构笔记',
        kind: 'spec',
        sizeLabel: '8.7 KB',
        host: '本机共享区',
        updatedAt: now - 1 * DAY,
        preview: '# ACP 接入备忘\n\n- 主通道使用 JSON-RPC 2.0 over stdio / SSH\n- 远端 devbox-bj-02 由 systemd --user 保活，避免合盖 SIGHUP\n- 遇 SSO 或 OTP 交互时一键展开 PTY 接管',
      },
      {
        id: 'file_sla_policy',
        name: 'team-sla-baseline.csv',
        folder: '发布 A',
        kind: 'data',
        sizeLabel: '1.8 KB',
        host: 'Core 知识库',
        updatedAt: now - 3 * DAY,
        preview: 'project,channel,reminder_hours,owner\n发布 A,chat,48,me\n发布 A,approval,24,me\n研发平台,codebase-mr,24,me',
      },
    ],
    routines: [
      {
        id: 'rt_briefing',
        name: '早晚报自动编排',
        triggerKind: 'schedule',
        triggerLabel: '工作日 08:30 · 19:00',
        runtimeId: 'local:claude',
        enabled: true,
        description: '按优先级汇总飞书未结请求、代码评审与已自动完结项，刷新「每日早晚报 · 活刊」。',
        instruction: '读取过去一个窗口内 Core 账本变化，合并同人重复消息，将非紧急项归入静默摘要，不触发任何外部发送。',
        dryRunSample: {
          scanned: 46,
          matched: 7,
          examples: ['汇总 2 条小林重复请求为 1 项', '标出 demo/work!17 为关键前置', '自动折叠 19 条已完结通知'],
        },
        runs: [
          { id: 'rr_1', at: now - 52 * MIN, durationMs: 1420, status: 'ok', summary: '已生成今日 14:00 快照，归并节省 1 条重复提醒' },
          { id: 'rr_2', at: now - 24 * HOUR, durationMs: 1280, status: 'ok', summary: '已归档昨日晚报，含 3 项已自动完结事项' },
        ],
      },
      {
        id: 'rt_mr_prereview',
        name: 'MR 新提交自动预审',
        triggerKind: 'event',
        triggerLabel: '事件 · Codebase MR 提及我',
        runtimeId: 'bj02:codex',
        enabled: true,
        description: '检测到指派给我的新 MR 或新 commit 时，在 devbox-bj-02 自动建隔离 worktree 做只读预审。',
        instruction: '执行只读 diff 审查并列出缺失边界测试；涉及运行测试命令前必须暂停等待本人审批。',
        dryRunSample: {
          scanned: 14,
          matched: 3,
          examples: ['demo/work!17（已触发预审）', 'infra/gateway!88（命中只读审查）', 'docs/readme!12（纯文档跳过）'],
        },
        runs: [
          { id: 'rr_3', at: now - 26 * MIN, durationMs: 2150, status: 'ok', summary: '已拉起 sess_mr17_bj02 并定位 MaxRetries 边界，等待单测审批' },
        ],
      },
      {
        id: 'rt_release_page',
        name: '刷新「发布 A 实时追踪页」',
        triggerKind: 'event',
        triggerLabel: '每 30 分钟 · 事态变更触发',
        runtimeId: 'local:claude',
        enabled: true,
        description: '一旦 MR!17、APR_801 或小林会话状态变化，自动更新活页面中的依赖链与风险段。',
        instruction: '仅同步经 Core SoR 核验的状态，若上下文版本升级则标记旧草稿待复核。',
        dryRunSample: {
          scanned: 28,
          matched: 5,
          examples: ['同步 MR!17 +14 -2 变更', '更新 APR_801 条件 Watch 提示', '记录小林会话待核验状态'],
        },
        runs: [
          { id: 'rr_4', at: now - 4 * MIN, durationMs: 680, status: 'ok', summary: '已同步最新 4 项待拍板状态至活页面' },
        ],
      },
      {
        id: 'rt_friday_hygiene',
        name: '周五代码与记忆整理',
        triggerKind: 'schedule',
        triggerLabel: '每周五 17:30',
        runtimeId: 'local:codex',
        enabled: false,
        description: '扫描本周临时 worktree 与过时私有笔记，给出清理建议清单，默认不自动删除。',
        instruction: '列出超过 7 天未活跃的 worktree 与过期 deadline 记录，生成只读清理报告。',
        dryRunSample: {
          scanned: 19,
          matched: 2,
          examples: ['wt/debug-canvas-zoom（已停止 9 天）', '1 条去年旧脚手架笔记'],
        },
        runs: [],
      },
    ],
    skills: [
      {
        id: 'sk_mr_review',
        command: '/mr-review',
        name: 'Go 并发与重试边界预审',
        summary: '检查 timeout、retry 上限、context 取消与 data race，输出最小改动补丁建议。',
        enabled: true,
        usageCount: 18,
        source: 'builtin · SKILL.md',
        markdown: '# /mr-review\n\n## 目标\n在隔离 worktree 中只读审查 Go MR，重点定位并发竞态与重试风暴。\n\n## 步骤\n1. 阅读变更文件与调用方。\n2. 核对 MaxRetries、退避上限与 context.Done() 处理。\n3. 如需执行 `go test -race`，发起显式审批请求。\n4. 输出「结论 + 风险行号 + 建议断言」三段式摘要。',
      },
      {
        id: 'sk_merge_reply',
        command: '/merge-reply',
        name: '同人多条飞书消息合并回复',
        summary: '将同一协作者的碎片追问收拢为 1 条结构化回复草稿，附引用锚点。',
        enabled: true,
        usageCount: 31,
        source: '从历史会话沉淀',
        markdown: '# /merge-reply\n\n## 规则\n- 先给 1 句总体结论与预计时间。\n- 按要点逐项回应，保留原消息锚点。\n- 若检测到对方短时间内补发新版链接，暂停草稿并提示复核。\n- 禁止空话套话，控制在 5 行以内。',
      },
      {
        id: 'sk_release_page',
        command: '/release-page',
        name: '生成发布窗口活追踪页',
        summary: '拉取指定项目的 MR、审批与关键群聊，装配成持续自动刷新的 Page。',
        enabled: true,
        usageCount: 9,
        source: '从发布 A 沉淀',
        markdown: '# /release-page\n\n## 输入\n- 项目名（如 `发布 A`）\n\n## 输出结构\n1. 核心阻塞与依赖链\n2. 待我拍板清单\n3. 关联 CLI 运行态与测试状态\n4. 风险与回滚检查',
      },
    ],
    connectors: [
      {
        id: 'conn_lark',
        name: '飞书 Lark',
        category: '消息与协作',
        desc: '读取会话与提醒上下文；设为「可交互」时外发仍受 5 秒撤回缓冲与本地 WAL 保护。',
        level: 'read',
        maxLevel: 'interact',
        statusText: '实时 SSE 在线',
        accountHint: 'Core 只读感知源',
        glyph: '飞',
        tint: '#e8f3ec',
      },
      {
        id: 'conn_codebase',
        name: 'Codebase & Git',
        category: '研发与代码',
        desc: '读取 MR Diff、CI 结果并在隔离 Git worktree 内创建本地改动与补测。',
        level: 'interact',
        maxLevel: 'interact',
        statusText: '已就绪 · worktree 隔离',
        accountHint: '本机 + devbox-bj-02',
        glyph: 'G',
        tint: '#efebff',
      },
      {
        id: 'conn_approval',
        name: '飞书审批',
        category: '消息与协作',
        desc: '实时追踪待我审批单与前置依赖；按安全红线锁定只读，绝不代点同意。',
        level: 'read',
        maxLevel: 'read',
        lockReason: '安全红线已锁定：审批动作必须由本人亲自确认',
        statusText: '只读锁定',
        accountHint: '仅追踪与条件唤醒',
        glyph: '审',
        tint: '#fef6e7',
      },
      {
        id: 'conn_devbox',
        name: 'devbox-bj-02 节点',
        category: '算力与主机',
        desc: '通过 SSH 隧道连接远程 Linux 开发机，由 systemd --user 常驻保活 CLI 进程。',
        level: 'interact',
        maxLevel: 'interact',
        statusText: '18ms · SSH 在线',
        accountHint: 'ACP + PTY 逃生舱',
        glyph: 'B2',
        tint: '#eaedff',
      },
      {
        id: 'conn_calendar',
        name: 'Mac 日历与本地文件',
        category: '本机环境',
        desc: '同步会议安排以避开深度工作时段，按需读取授权目录内的参考文档。',
        level: 'off',
        maxLevel: 'interact',
        statusText: '未开启',
        accountHint: '仅授权文件夹可见',
        glyph: '历',
        tint: '#f2f2f5',
      },
      {
        id: 'conn_mcp',
        name: 'MCP 工具扩展',
        category: '扩展协议',
        desc: '挂载内部文档、监控告警或数据库只读查询等 Model Context Protocol 服务。',
        level: 'read',
        maxLevel: 'interact',
        statusText: '2 个本地服务已连接',
        accountHint: '仅只读查询工具',
        glyph: 'M',
        tint: '#f4effe',
      },
    ],
    memorySentences,
    filesMd: {
      'Identity.md': rebuildIdentityMarkdown(profile),
      'Soul.md': [
        '# Soul.md',
        '',
        '## 表达风格',
        '- 先给明确结论，再列关键依据与时间点。',
        '- 用短句和主动语态，不写空话套话，不堆装饰性表情。',
        '- 重要判断附上原始消息或代码行号引用。',
        '',
        '## 不可绕过的边界',
        '- 绝不代点飞书审批或未授权的外部写操作。',
        '- 全部外发草稿必须经过 5 秒本地撤回缓冲与 WAL 幂等记录。',
        '- 未关联事态的临时 CLI 会话禁止直接外发消息。',
        '- 临时子 Agent 仅允许单次放行或拒绝，禁止会话级自动放行。',
        '',
      ].join('\n'),
      'Memory.md': rebuildMemoryMarkdown(memorySentences),
    },
    vault: [
      {
        id: 'vk_ssh_bj02',
        name: 'devbox-bj-02 SSH 密钥',
        kind: 'ssh',
        masked: 'SHA256:9fA2••••••••••k8Q1',
        scope: '仅 SSH 隧道与远程 Node Daemon',
        lastUsedAt: now - 3 * MIN,
        expiresLabel: '长期有效 · 硬件钥匙保护',
      },
      {
        id: 'vk_sso_corp',
        name: '内部 Go Proxy SSO 令牌',
        kind: 'sso',
        masked: 'sso_live_••••••••••4c9e',
        scope: 'bj02 依赖拉取（代理层注入）',
        lastUsedAt: now - 48 * MIN,
        expiresLabel: '剩余 11h 42m',
      },
      {
        id: 'vk_git_pat',
        name: 'Codebase 只读访问令牌',
        kind: 'token',
        masked: 'cb_pat_••••••••••7b12',
        scope: 'MR Diff / CI 状态查询',
        lastUsedAt: now - 14 * MIN,
        expiresLabel: '28 天后轮换',
      },
      {
        id: 'vk_lark_ro',
        name: '飞书只读感知会话',
        kind: 'session',
        masked: 'lark_ro_••••••••••f7ce',
        scope: 'Core 本地消息同步（禁外发）',
        lastUsedAt: now - 1 * MIN,
        expiresLabel: '活跃中',
      },
    ],
  }
}

export function buildSuperMePayload(state: SuperMeState) {
  const lineCount =
    state.filesMd['Identity.md'].trimEnd().split('\n').length +
    state.filesMd['Soul.md'].trimEnd().split('\n').length +
    state.filesMd['Memory.md'].trimEnd().split('\n').length
  return {
    ...state,
    lineCount,
  }
}
