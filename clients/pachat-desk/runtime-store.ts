import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type EnforcementLevel = 'hard' | 'approval' | 'prompt'
export type HostKind = 'local' | 'ssh'
export type RuntimeChannel = 'acp' | 'pty'
export type RuntimeAuth = 'ok' | 'login_required' | 'offline'
export type SessionStatus = 'idle' | 'working' | 'blocked' | 'done' | 'failed' | 'lost'
export type SessionLink = 'attached' | 'detached'
export type SessionOrigin = 'user_dock' | 'router' | 'agent'
export type TurnStatus = 'running' | 'blocked' | 'completed' | 'failed' | 'interrupted'
export type SandboxMode = 'read_only' | 'workspace_write'

export interface Host {
  id: string
  label: string
  shortLabel: string
  kind: HostKind
  address: string
  online: boolean
  latencyMs: number
  nodeVersion: string
  daemon: string
  sandboxBackend: string
}

export interface RuntimeCapability {
  key: string
  label: string
  enforcement: EnforcementLevel
  note: string
}

export interface Runtime {
  id: string // e.g. "local:codex" | "bj02:codex"
  hostId: string
  cli: string // open string, presets: "codex" | "claude" | "opencode" | ...
  preset: 'codex' | 'claude' | 'opencode' | 'custom'
  name: string
  version: string
  binaryPath: string
  channel: RuntimeChannel
  auth: RuntimeAuth
  authHint?: string
  hasSprite: boolean
  hidden?: boolean
  order: number
  capabilities: RuntimeCapability[]
  recentCwds: string[]
}

export type AgentSpec =
  | {
      id: string
      kind: 'configured'
      name: string
      summary: string
      instructions: string
      sourcePath: string
      iconAsset?: string
      defaultRuntime?: string
      sandbox: SandboxMode
      skills: string[]
      promotedFromSessionId?: string
      createdAt: number
    }
  | {
      id: string
      kind: 'ephemeral'
      name: string
      summary: string
      instructions: string
      defaultRuntime?: string
      sandbox: 'read_only'
      parentSessionId: string
      allowNestedSpawn: false
      promotedToSpecId?: string
      createdAt: number
    }
  | {
      id: string
      kind: 'external_service'
      name: string
      summary: string
      protocol: 'mcp' | 'a2a'
      endpoint: string
      status: 'v2_reserved'
      iconAsset?: string
      createdAt: number
    }

export interface KnowledgeSnapshotRef {
  id: string
  rev: number
  hours?: number
}

export interface Artifact {
  id: string
  turnId: string
  kind: 'diff' | 'file' | 'test_report' | 'draft'
  title: string
  summary: string
  sha256: string
  uri: string
  stats?: string
  createdAt: number
}

export interface PermissionRequest {
  id: string
  sessionId: string
  turnId: string
  tool: string
  command?: string
  cwd: string
  network: boolean
  summary: string
  options: Array<'once' | 'session' | 'reject'>
  decision?: 'once' | 'session' | 'reject'
  downstreamSent?: 'allow_once' | 'deny'
  autoAnsweredByHubCache?: boolean
  note?: string
  decidedAt?: number
}

export interface Turn {
  id: string
  sessionId: string
  seq: number
  prompt: string
  contextRev?: number
  knowledgeSnapshot: KnowledgeSnapshotRef[]
  stale: boolean
  staleReason?: string
  status: TurnStatus
  enforcement: EnforcementLevel
  steps: Array<{ at: number; ok: boolean; text: string }>
  response?: string
  diffLines?: Array<{ kind: 'hdr' | 'ctx' | 'add' | 'del'; oldNo?: number; newNo?: number; text: string }>
  diffComments?: Array<{ id: string; line: number; text: string; at: number }>
  artifacts: Artifact[]
  permission?: PermissionRequest
  startedAt: number
  finishedAt?: number
}

export interface PtyLine {
  at: number
  kind: 'sys' | 'in' | 'out' | 'warn' | 'ok'
  text: string
}

export interface Session {
  id: string
  title: string
  runtimeId: string
  specId?: string
  episodeId: string | null
  episodeTitle?: string | null
  cwd: string
  worktree?: { branch: string; path: string }
  nativeSessionId: string
  status: SessionStatus
  link: SessionLink
  ptyAttachable: boolean
  ptyNeedsOtp?: boolean
  origin: SessionOrigin
  sandbox: SandboxMode
  parentSessionId?: string
  hubApprovalCache: string[] // tool/prefix keys cached by Hub -> always emits allow_once downstream
  turns: Turn[]
  ptyLog: PtyLine[]
  createdAt: number
  updatedAt: number
  lastCompletedAt?: number
}

export interface SkillDoc {
  id: string
  name: string
  path: string
  summary: string
}

export interface RuntimeStoreState {
  hosts: Host[]
  runtimes: Runtime[]
  specs: AgentSpec[]
  skills: SkillDoc[]
  sessions: Session[]
  recentScanHit: boolean
  hubAuditLog: Array<{ id: string; at: number; text: string }>
}

function sha(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12)
}

const DEFAULT_MR_DIFF: Turn['diffLines'] = [
  { kind: 'hdr', text: '@@ -82,11 +82,19 @@ func (c *Client) DoWithRetry(ctx context.Context, req *Request) (*Response, error)' },
  { kind: 'ctx', oldNo: 82, newNo: 82, text: '  backoff := c.cfg.InitialBackoff' },
  { kind: 'ctx', oldNo: 83, newNo: 83, text: '  for attempt := 0; ; attempt++ {' },
  { kind: 'del', oldNo: 84, text: '    if c.cfg.MaxRetries > 0 && attempt >= c.cfg.MaxRetries {' },
  { kind: 'add', newNo: 84, text: '    limit := c.effectiveMaxRetries()' },
  { kind: 'add', newNo: 85, text: '    if attempt >= limit {' },
  { kind: 'add', newNo: 86, text: '      return nil, fmt.Errorf("retry limit %d exceeded: %w", limit, lastErr)' },
  { kind: 'del', oldNo: 85, text: '      return nil, lastErr' },
  { kind: 'ctx', oldNo: 86, newNo: 87, text: '    }' },
  { kind: 'ctx', oldNo: 87, newNo: 88, text: '    resp, err := c.sendOnce(ctx, req)' },
  { kind: 'ctx', oldNo: 88, newNo: 89, text: '    if err == nil { return resp, nil }' },
  { kind: 'add', newNo: 90, text: '    if errors.Is(err, context.DeadlineExceeded) && attempt >= limit-1 {' },
  { kind: 'add', newNo: 91, text: '      return nil, fmt.Errorf("timeout at final retry %d: %w", attempt+1, err)' },
  { kind: 'add', newNo: 92, text: '    }' },
  { kind: 'ctx', oldNo: 89, newNo: 93, text: '    lastErr = err' },
  { kind: 'hdr', text: '@@ -12,4 +12,18 @@ pkg/retry/client_test.go (新增边界断言)' },
  { kind: 'add', newNo: 14, text: 'func TestDoWithRetry_CapsTimeoutRetries(t *testing.T) {' },
  { kind: 'add', newNo: 15, text: '  c := NewClient(Config{MaxRetries: 0, InitialBackoff: time.Millisecond})' },
  { kind: 'add', newNo: 16, text: '  _, err := c.DoWithRetry(context.Background(), timeoutReq())' },
  { kind: 'add', newNo: 17, text: '  require.ErrorContains(t, err, "retry limit 3 exceeded")' },
  { kind: 'add', newNo: 18, text: '}' },
]

export function createInitialRuntimeState(seed?: {
  mrEpisodeId?: string
  mrTitle?: string
  chatEpisodeId?: string
  chatTitle?: string
  chatKnowledge?: KnowledgeSnapshotRef[]
  aprKnowledge?: KnowledgeSnapshotRef[]
}): RuntimeStoreState {
  const now = Date.now()
  const hosts: Host[] = [
    {
      id: 'local',
      label: '本机 macOS',
      shortLabel: '本机',
      kind: 'local',
      address: '127.0.0.1 (同进程 launchd)',
      online: true,
      latencyMs: 1,
      nodeVersion: 'v0.1.0-local',
      daemon: 'pachat-core (同进程)',
      sandboxBackend: 'Seatbelt (macOS)',
    },
    {
      id: 'bj02',
      label: 'devbox-bj-02',
      shortLabel: 'bj02',
      kind: 'ssh',
      address: 'ssh://devbox-bj-02.internal',
      online: true,
      latencyMs: 14,
      nodeVersion: 'v0.1.0-linux-arm64',
      daemon: 'systemd --user · SSH 反向隧道',
      sandboxBackend: 'bubblewrap + Landlock',
    },
  ]

  const codexCaps: RuntimeCapability[] = [
    { key: 'sandbox', label: 'OS 沙箱隔离', enforcement: 'hard', note: '按 Thread 注入 read-only / workspace-write' },
    { key: 'permission', label: '命令执行审批', enforcement: 'approval', note: 'Hub 托管 session 缓存，下游恒发 allow_once' },
    { key: 'mcp_global', label: '全局 MCP 裁剪', enforcement: 'prompt', note: 'config.toml 全局 MCP 默认加载，需靠审批兜底' },
  ]
  const claudeCaps: RuntimeCapability[] = [
    { key: 'sandbox', label: '工作区写入约束', enforcement: 'approval', note: 'ACP 在 request_permission 阶段拦截越权写' },
    { key: 'permission', label: '工具调用审批', enforcement: 'approval', note: '永不触发 CLI allow_always，防跨会话外溢' },
    { key: 'subagent', label: '内部 Task 遮蔽', enforcement: 'prompt', note: 'CLI 内部子 Task 对 Hub 不可见，仅作提示约束' },
  ]
  const openCodeCaps: RuntimeCapability[] = [
    { key: 'sandbox', label: 'ACP 只读模式', enforcement: 'approval', note: '通过 opencode acp JSON-RPC 2.0 审批' },
    { key: 'permission', label: '命令执行审批', enforcement: 'approval', note: 'Hub 拦截并逐次下发 allow_once' },
  ]

  const runtimes: Runtime[] = [
    {
      id: 'local:codex',
      hostId: 'local',
      cli: 'codex',
      preset: 'codex',
      name: 'Codex',
      version: '0.172.0',
      binaryPath: join(homedir(), '.nvm/versions/node/v24.15.0/bin/codex'),
      channel: 'acp',
      auth: 'ok',
      hasSprite: true,
      order: 0,
      capabilities: codexCaps,
      recentCwds: ['~/workspace/aiu-spy', '~/workspace/pachat-lark', '~/workspace/web-console'],
    },
    {
      id: 'local:claude',
      hostId: 'local',
      cli: 'claude',
      preset: 'claude',
      name: 'Claude Code',
      version: '2.1.335',
      binaryPath: join(homedir(), '.local/bin/claude'),
      channel: 'acp',
      auth: 'ok',
      hasSprite: true,
      order: 1,
      capabilities: claudeCaps,
      recentCwds: ['~/workspace/aiu-spy', '~/Documents/notes'],
    },
    {
      id: 'local:opencode',
      hostId: 'local',
      cli: 'opencode',
      preset: 'opencode',
      name: 'OpenCode',
      version: '1.3.13',
      binaryPath: join(homedir(), '.nvm/versions/node/v24.15.0/bin/opencode'),
      channel: 'acp',
      auth: 'ok',
      hasSprite: false,
      order: 2,
      capabilities: openCodeCaps,
      recentCwds: ['~/workspace/aiu-spy'],
    },
    {
      id: 'bj02:codex',
      hostId: 'bj02',
      cli: 'codex',
      preset: 'codex',
      name: 'Codex',
      version: '0.172.0',
      binaryPath: '/opt/dev/bin/codex',
      channel: 'acp',
      auth: 'ok',
      hasSprite: true,
      order: 0,
      capabilities: codexCaps,
      recentCwds: ['/srv/repos/backend-core', '/srv/repos/gateway-go'],
    },
    {
      id: 'bj02:claude',
      hostId: 'bj02',
      cli: 'claude',
      preset: 'claude',
      name: 'Claude Code',
      version: '2.1.335',
      binaryPath: '/home/dev/.local/bin/claude',
      channel: 'pty',
      auth: 'login_required',
      authHint: '远端 SSO 令牌已过期，点击将直接打开 PTY 登录抽屉（敲 sso-login 体验恢复）。',
      hasSprite: true,
      order: 1,
      capabilities: claudeCaps,
      recentCwds: ['/srv/repos/backend-core'],
    },
    {
      id: 'bj02:opencode',
      hostId: 'bj02',
      cli: 'opencode',
      preset: 'opencode',
      name: 'OpenCode',
      version: '1.2.0',
      binaryPath: '/usr/local/bin/opencode',
      channel: 'acp',
      auth: 'offline',
      authHint: '未在 devbox-bj-02 启动 opencode acp 探针。',
      hasSprite: false,
      order: 2,
      capabilities: openCodeCaps,
      recentCwds: ['/srv/repos/backend-core'],
    },
  ]

  const specs: AgentSpec[] = [
    {
      id: 'spec-mr-reviewer',
      kind: 'configured',
      name: 'mr-reviewer',
      summary: '专注大仓 MR diff 审查、边界单测与并发竞态检查',
      instructions: '在独立 worktree 中只读分析改动，优先检查超时重试上限、错误处理与竞态风险，不修改无关文件。',
      sourcePath: '.superagent/agents/mr-reviewer.md',
      defaultRuntime: 'bj02:codex',
      sandbox: 'read_only',
      skills: ['go-race-audit', 'diff-evidence-format'],
      createdAt: now - 86_400_000 * 5,
    },
    {
      id: 'spec-chat-triage',
      kind: 'configured',
      name: 'chat-digest-drafter',
      summary: '归并同协作对象多条飞书请求，生成带签名知识引用的回复草稿',
      instructions: '仅引用 Hub 注入的签名 KnowledgeVersion 与 Core 实查证据，严禁把 MEMORY.md 当作外发依据。',
      sourcePath: '~/.superagent/agents/chat-digest-drafter.md',
      iconAsset: 'hermes',
      defaultRuntime: 'local:claude',
      sandbox: 'read_only',
      skills: ['reply-tone-pachat'],
      createdAt: now - 86_400_000 * 12,
    },
    {
      id: 'spec-release-checklist',
      kind: 'configured',
      name: 'release-prep-manus',
      summary: '跨系统审批前置检查清单（已从左轨移入 Agent 库，不代点审批）',
      instructions: '汇总关联 MR 状态与发布窗约定，产出只读检查清单，遵守红线绝不代点审批。',
      sourcePath: '~/.superagent/agents/release-prep-manus.md',
      iconAsset: 'manus',
      defaultRuntime: 'local:claude',
      sandbox: 'read_only',
      skills: ['approval-precheck'],
      createdAt: now - 86_400_000 * 8,
    },
    {
      id: 'spec-org-oncall',
      kind: 'external_service',
      name: 'org-oncall-triager',
      summary: '公司存量值班排障 Agent（V2 预留联合类型，不污染左轨 CLI 槽）',
      protocol: 'a2a',
      endpoint: 'https://a2a.internal/agents/oncall-triager',
      status: 'v2_reserved',
      createdAt: now - 86_400_000 * 2,
    },
    {
      id: 'spec-org-sec',
      kind: 'external_service',
      name: 'org-fde-scanner',
      summary: '安全合规自动扫描端点（V2 预留 MCP 接入）',
      protocol: 'mcp',
      endpoint: 'mcp://sec.internal/fde-readonly',
      status: 'v2_reserved',
      createdAt: now - 86_400_000 * 2,
    },
  ]

  const skills: SkillDoc[] = [
    { id: 'sk-1', name: 'go-race-audit', path: '.superagent/skills/go-race-audit/SKILL.md', summary: '纯提示词 SOP（按 Q5 降级为 Skill，不单独建 Agent）' },
    { id: 'sk-2', name: 'approval-precheck', path: '~/.superagent/skills/approval-precheck/SKILL.md', summary: '飞书审批单前置核对条目与禁止代点红线' },
    { id: 'sk-3', name: 'reply-tone-pachat', path: '~/.superagent/skills/reply-tone-pachat/SKILL.md', summary: '简短、无废话、必带证据引用的回复口径' },
    { id: 'sk-4', name: 'diff-evidence-format', path: '.superagent/skills/diff-evidence-format/SKILL.md', summary: '评审产物附 sha256 哈希与精确行号' },
  ]

  const mrEp = seed?.mrEpisodeId ?? null
  const chatEp = seed?.chatEpisodeId ?? null
  const mrDiffSha = sha('MR!17:pkg/retry/client.go:+19-2')
  const chatDraftSha = sha('chat:lin:merged-draft:v1')

  const sessions: Session[] = [
    {
      id: 'sess_mr17_bj02',
      title: 'MR!17 超时重试预审与单测',
      runtimeId: 'bj02:codex',
      specId: 'spec-mr-reviewer',
      episodeId: mrEp,
      episodeTitle: seed?.mrTitle ?? '发布 A · demo/work!17',
      cwd: '/srv/repos/backend-core',
      worktree: { branch: 'wt/mr-17-retry', path: '/srv/worktrees/backend-core/mr-17-retry' },
      nativeSessionId: 'thr_0198cd4a92f1',
      status: 'blocked',
      link: 'attached',
      ptyAttachable: true,
      ptyNeedsOtp: false,
      origin: 'router',
      sandbox: 'workspace_write',
      hubApprovalCache: [],
      createdAt: now - 9 * 60_000,
      updatedAt: now - 2 * 60_000,
      turns: [
        {
          id: 'turn_mr17_1',
          sessionId: 'sess_mr17_bj02',
          seq: 1,
          prompt: '在独立 worktree 中预审 demo/work!17 的超时重试改动，定位边界漏洞并补一条竞态单测。',
          contextRev: 1,
          knowledgeSnapshot: seed?.aprKnowledge ?? [],
          stale: false,
          status: 'blocked',
          enforcement: 'approval',
          steps: [
            { at: now - 8 * 60_000, ok: true, text: '已在 devbox-bj-02 创建 git worktree wt/mr-17-retry 并通过 wait-for-setup 探针' },
            { at: now - 6 * 60_000, ok: true, text: '已分析 pkg/retry/client.go 与 client_test.go（读取 312 行）' },
            { at: now - 4 * 60_000, ok: true, text: '定位漏洞：MaxRetries == 0 时循环无默认上限，DeadlineExceeded 未提前截断' },
            { at: now - 3 * 60_000, ok: true, text: '已生成补丁与 TestDoWithRetry_CapsTimeoutRetries（+14 -2）' },
          ],
          diffLines: DEFAULT_MR_DIFF,
          diffComments: [],
          artifacts: [
            {
              id: 'art_mr17_diff',
              turnId: 'turn_mr17_1',
              kind: 'diff',
              title: 'pkg/retry/client.go & client_test.go',
              summary: '收紧默认最大重试次数为 3 并补超时边界断言',
              sha256: mrDiffSha,
              uri: 'worktree://bj02/wt/mr-17-retry/patch.diff',
              stats: '+14 -2',
              createdAt: now - 3 * 60_000,
            },
          ],
          permission: {
            id: 'perm_mr17_race',
            sessionId: 'sess_mr17_bj02',
            turnId: 'turn_mr17_1',
            tool: 'shell',
            command: 'go test ./pkg/retry/... -race -count=1',
            cwd: '/srv/worktrees/backend-core/mr-17-retry',
            network: false,
            summary: '运行断网沙箱竞态单测以验证补丁',
            options: ['once', 'session', 'reject'],
          },
          startedAt: now - 9 * 60_000,
        },
      ],
      ptyLog: [
        { at: now - 8 * 60_000, kind: 'sys', text: '[herdr-core] attached to devbox-bj-02 :: wt/mr-17-retry (pid 48210, systemd --user)' },
        { at: now - 8 * 60_000, kind: 'out', text: 'git worktree add /srv/worktrees/backend-core/mr-17-retry -b wt/mr-17-retry -> ok' },
        { at: now - 7 * 60_000, kind: 'out', text: 'wait-for-setup: go version go1.24.2 linux/arm64 · cache warm' },
        { at: now - 3 * 60_000, kind: 'warn', text: '[acp] awaiting PermissionRequest perm_mr17_race: go test ./pkg/retry/... -race -count=1' },
        { at: now - 3 * 60_000, kind: 'sys', text: '提示：输入 help、git status、sso-login 或 go test 体验真实交互接管。' },
      ],
    },
    {
      id: 'sess_chat_local',
      title: '小林合并请求预核与起草',
      runtimeId: 'local:claude',
      specId: 'spec-chat-triage',
      episodeId: chatEp,
      episodeTitle: seed?.chatTitle ?? '发布 A · 小林（2 项合并）',
      cwd: '~/workspace/aiu-spy',
      nativeSessionId: 'cc_9941f0b2-a12c',
      status: 'done',
      link: 'attached',
      ptyAttachable: true,
      origin: 'router',
      sandbox: 'read_only',
      hubApprovalCache: [],
      createdAt: now - 26 * 60_000,
      updatedAt: now - 18 * 60_000,
      lastCompletedAt: now - 18 * 60_000,
      turns: [
        {
          id: 'turn_chat_1',
          sessionId: 'sess_chat_local',
          seq: 1,
          prompt: '归并小林的两条聊天请求，严格按 Hub 注入的签名知识版本起草一条合并回复。',
          contextRev: 1,
          knowledgeSnapshot: seed?.chatKnowledge ?? [],
          stale: false,
          status: 'completed',
          enforcement: 'approval',
          steps: [
            { at: now - 25 * 60_000, ok: true, text: '已注入 Hub 签名知识快照（不读取私有 MEMORY.md 作为依据）' },
            { at: now - 20 * 60_000, ok: true, text: '已核对 2 条消息原文并合成单一合并回复草稿' },
          ],
          response: '已完成只读预核并生成引用草稿。如果你在幕僚台修订「聊天请求提醒时限」为 72 小时，或点「模拟新消息打断」，只有本 Turn #1 会被标为 stale，Session 本身保持存活可直接发 Turn #2。',
          artifacts: [
            {
              id: 'art_chat_draft',
              turnId: 'turn_chat_1',
              kind: 'draft',
              title: '合并回复草稿 · 小林',
              summary: '基于签名知识快照起草，尚未通过 WAL 外发',
              sha256: chatDraftSha,
              uri: 'draft://episode/chat-lin/v1',
              createdAt: now - 18 * 60_000,
            },
          ],
          startedAt: now - 26 * 60_000,
          finishedAt: now - 18 * 60_000,
        },
      ],
      ptyLog: [
        { at: now - 26 * 60_000, kind: 'sys', text: '[acp] local:claude @ ~/workspace/aiu-spy (read_only)' },
        { at: now - 18 * 60_000, kind: 'ok', text: 'Turn #1 completed · artifact sha256=' + chatDraftSha },
      ],
    },
    {
      id: 'sess_adhoc_lost',
      title: '排查 SwiftUI Canvas 缩放抖动',
      runtimeId: 'local:codex',
      episodeId: null,
      episodeTitle: null,
      cwd: '~/workspace/aiu-spy',
      worktree: { branch: 'debug/canvas-zoom', path: '~/worktrees/aiu-spy/canvas-zoom' },
      nativeSessionId: 'thr_0198a11c7702',
      status: 'lost',
      link: 'attached',
      ptyAttachable: true,
      origin: 'user_dock',
      sandbox: 'read_only',
      hubApprovalCache: [],
      createdAt: now - 3 * 3600_000,
      updatedAt: now - 2 * 3600_000,
      turns: [
        {
          id: 'turn_adhoc_1',
          sessionId: 'sess_adhoc_lost',
          seq: 1,
          prompt: '排查 DeskCanvasView 缩放到 75% 时连线标签偏移的根因。',
          knowledgeSnapshot: [],
          stale: false,
          status: 'completed',
          enforcement: 'hard',
          steps: [
            { at: now - 175 * 60_000, ok: true, text: '未挂载 Episode，Hub 未注入任何业务知识（knowledgeSnapshot 为空）' },
            { at: now - 170 * 60_000, ok: true, text: '已定位标签锚点未乘 zoom 比例；本地进程已退出，可按 thr_0198a11c7702 一键 resume' },
          ],
          response: '已定位偏移根因。注意：此 Session 未挂载 Episode，禁止通过 WAL 外发，如需纳入幕僚台可点顶部「挂载到事态」。',
          artifacts: [],
          startedAt: now - 180 * 60_000,
          finishedAt: now - 170 * 60_000,
        },
      ],
      ptyLog: [
        { at: now - 180 * 60_000, kind: 'sys', text: '[acp] local:codex @ ~/workspace/aiu-spy (nativeSessionId=thr_0198a11c7702)' },
        { at: now - 120 * 60_000, kind: 'warn', text: '远端/子进程已确认退出 (status=lost)，可点击 Resume 恢复上下文。' },
      ],
    },
  ]

  return {
    hosts,
    runtimes,
    specs,
    skills,
    sessions,
    recentScanHit: false,
    hubAuditLog: [
      { id: 'aud_1', at: now - 8 * 60_000, text: 'bj02:codex 创建 Session sess_mr17_bj02 (worktree wt/mr-17-retry)' },
      { id: 'aud_2', at: now - 3 * 60_000, text: 'Turn #1 触发 PermissionRequest perm_mr17_race (等待审批)' },
    ],
  }
}

export function reconcileKnowledgeStaleness(
  state: RuntimeStoreState,
  currentKnowledge: Record<string, { revision: number; hours?: number }>,
  contextRevs: Record<string, number>,
) {
  for (const sess of state.sessions) {
    for (const turn of sess.turns) {
      const reasons: string[] = []
      if (sess.episodeId && turn.contextRev !== undefined) {
        const latestRev = contextRevs[sess.episodeId] ?? 1
        if (latestRev > turn.contextRev) {
          reasons.push(`事态上下文已更新至 rev.${latestRev}（本轮锁定 rev.${turn.contextRev}）`)
        }
      }
      for (const ref of turn.knowledgeSnapshot) {
        const live = currentKnowledge[ref.id]
        if (live && live.revision > ref.rev) {
          reasons.push(`签名知识「${ref.id}」已升至 v${live.revision}（本轮锁定 v${ref.rev}）`)
        }
      }
      if (reasons.length > 0) {
        turn.stale = true
        turn.staleReason = reasons.join('；')
      }
    }
  }
}

export function makeArtifactHash(seed: string): string {
  return sha(seed + ':' + randomUUID().slice(0, 6))
}
