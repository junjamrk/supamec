// Sessions, the ledger, clues, code runs and the latest briefing: what the sidebar, the chief page, tasks, the clue
// canvas and each session's app read. Content follows prototype/fixture.json (episodes, runtime.sessions, edges),
// prototype/fixture-desk-api.js (two cross-scenario items) and prototype/sessions.js (SESSIONS).
import { createHash } from 'node:crypto'
import { ID, NOW, OWNER, SPEC } from './ids.mjs'

const at = local => Date.parse(local + '+08:00')
const iso = ms => new Date(ms).toISOString()
const hex = (text, n = 64) => createHash('sha256').update(text).digest('hex').slice(0, n)
const STREAM = {
  lin: 'ref:feishu/demo/conversation/oc_demo_lin', zhou: 'ref:feishu/demo/conversation/oc_demo_zhou',
  group: 'ref:feishu/demo/conversation/oc_demo_group', chen: 'ref:slack/demo/conversation/sl_chen',
  pr: 'ref:github/github.com/conversation/demo%2Fsupamec%23214', trade: 'ref:paper/demo/conversation/paper-desk',
}
const PERSON = { lin: 'ref:feishu/demo/participant/lin', zhou: 'ref:feishu/demo/participant/zhou', chen: 'ref:slack/demo/participant/chen' }
const TREE = { mr17: 'code:worktree:parity-mr17', lin: 'code:worktree:parity-lin', canvas: 'code:worktree:parity-canvas' }

// The avatar field (core/sessions/avatar.ts) carrying the prototype's values; Core derives the colour from a hash.
const face = (text, color) => ({ avatar: { kind: 'monogram', text, color } })
const AVATARS = {
  [ID.lin]: face('林', '#8f4736'), [ID.zhou]: face('周', '#3b5f8a'), [ID.chen]: face('陈', '#0f766e'), [ID.zhao]: face('赵', '#b45309'),
  [ID.group]: { avatar: { kind: 'image', asset: 'group-launch' } },
}
// prototype/sessions.js SESSIONS, in its order, then the code trees (07 §3: one session per worktree, under its codebase).
const ROWS = [
  [ID.lin, { attention: 'needs', attentionCount: 1, subtitle: '问了你两件事 · 回复已拟好' }],
  [ID.zhou, { attention: 'suggest', attentionCount: 1, subtitle: '等你看灰度发布单 · 49 小时' }],
  [ID.chen, {
    scenario: 'work', kind: 'person', title: '陈默', subtitle: '分身已回复 · 0:42 内可撤回', source: { id: 'slack', label: 'Slack' },
    surface: 'builtin:conversation', attention: 'undoable', attentionCount: 0, level: 'auto_undo', canDeliver: true,
    streams: [STREAM.chen], authors: [PERSON.chen], episodeIds: [],
  }],
  [ID.zhao, { attention: 'quiet', attentionCount: 0, subtitle: '昨天 · 没有待办' }],
  [ID.group, { attention: 'suggest', attentionCount: 1, subtitle: '你承诺周四给灰度结论', memberCount: 238 }],
  [TREE.mr17, {
    scenario: 'code', kind: 'worktree', title: 'MR!17 超时重试预审与单测', parent: 'backend-core', surface: 'builtin:worktree',
    attention: 'needs', attentionCount: 1, foregroundSpecId: SPEC.engineer, runIds: ['run_mr17'], updatedAt: at('2026-12-17T02:20:43'),
  }],
  [TREE.lin, {
    scenario: 'code', kind: 'worktree', title: '小林合并请求预核与起草', parent: 'supamec', surface: 'builtin:worktree',
    attention: 'quiet', attentionCount: 0, foregroundSpecId: SPEC.analyst, runIds: ['run_lin'], updatedAt: at('2026-12-17T02:04:43'),
  }],
  [TREE.canvas, {
    scenario: 'code', kind: 'worktree', title: '排查 SwiftUI Canvas 缩放抖动', parent: 'supamec', surface: 'builtin:worktree',
    attention: 'quiet', attentionCount: 0, foregroundSpecId: SPEC.engineer, runIds: ['run_canvas'], updatedAt: at('2026-12-17T00:22:43'),
  }],
  [ID.github, { attention: 'needs', attentionCount: 3, subtitle: '3 个评审等你 · 1 个 CI 失败', source: { id: 'github-read', label: '已连接 · @you' } }],
  [ID.trade, {
    scenario: 'apps', kind: 'app', title: '模拟交易', subtitle: '建议一笔模拟单 · 等你批准', source: { id: 'paper', label: '第三方场景包' },
    surface: 'pack:paper', attention: 'suggest', attentionCount: 0, packId: 'paper', streams: [STREAM.trade],
  }],
]

function sessions(r) {
  const recorded = new Map(r['/api/sessions'].sessions.map(s => [s.id, s]))
  const base = { owner: OWNER, level: null, muted: false, pinned: false, updatedAt: NOW }
  const rows = ROWS.map(([id, patch]) => ({ ...base, ...recorded.get(id), id, ...patch, ...AVATARS[id] }))
  const chief = { ...recorded.get(ID.chief), attention: 'needs', attentionCount: 6 }
  const assistants = [...recorded.values()].filter(s => s.kind === 'assistant')
  r['/api/sessions'] = { sessions: [chief, recorded.get(ID.brain), ...rows, ...assistants] }
  for (const row of [chief, ...rows]) {
    const key = '/api/sessions/' + encodeURIComponent(row.id)
    r[key] = r[key] ? { ...r[key], session: row } : { session: row, messages: [], related: [], results: [] }
  }
}

// One raw ledger item; the product's desk model derives the episode's title, person, tag, age and merge from it.
function obligation({ key, conclusion, state = 'pending_me', sor, category, project, since, streams, sourceTitle, extra = {} }) {
  const id = hex('parity-' + key)
  const event = 'ref:demo/demo/message/' + key
  const evidence = [{ kind: 'observation', ref: 'observation/private/' + (key.length + 1) }, { kind: 'event', ref: event }]
  return {
    id, direction: state === 'waiting_other' ? 'waiting' : 'owe_other', category, conclusion, systemOfRecord: sor,
    entityKey: 'ref:demo/demo/entity/' + key, pendingSince: iso(since), evidence, streams, priority: 'P2', priorityReason: conclusion,
    history: [{ state, occurredAt: iso(since), reason: `「${extra.message ?? conclusion}」`, evidence }],
    state, owner: OWNER, project, sourceTitle: { zh: sourceTitle, en: sourceTitle },
    actionVersion: 'observation/private/' + key + '/0/open', actionAsOf: iso(NOW - 60_000),
    ...(extra.counterparty && { counterparty: extra.counterparty }), ...(extra.sourceNames && { sourceNames: extra.sourceNames }),
    ...(extra.waitingFor && { waitingFor: extra.waitingFor }),
  }
}

const ITEMS = {
  mr17: obligation({ key: 'mr17', conclusion: 'demo/work!17 · 待我评审', sor: 'codebase-mr', category: 'mr', project: '研发项目',
    since: at('2026-12-16T23:22:00'), streams: [STREAM.group], sourceTitle: '合并请求',
    extra: { sourceNames: { 'ref:example/codebase/conversation/dev': '研发协作' } } }),
  apr801: obligation({ key: 'apr801', conclusion: 'APR_801 · 待我审批', sor: 'lark-approval', category: 'approval', project: '发布 A',
    since: at('2026-12-16T23:22:00'), streams: [STREAM.group], sourceTitle: '飞书审批' }),
  weekly: obligation({ key: '500000', conclusion: '核对周报里的发布指标', sor: 'chat', category: 'request', project: '发布 A',
    since: 1797268953000, streams: [STREAM.lin], sourceTitle: '会话原文',
    extra: { counterparty: { ref: PERSON.lin, name: '小林' }, message: '请帮我核对周报里的发布指标' } }),
  sprint: obligation({ key: '500002', conclusion: '核对下周迭代排期', sor: 'chat', category: 'request', project: '发布 A',
    since: 1797427353000, streams: [STREAM.lin], sourceTitle: '会话原文',
    extra: { counterparty: { ref: PERSON.lin, name: '小林' }, message: '请帮我核对下周迭代排期' } }),
  rollout: obligation({ key: '500003', conclusion: '看下灰度发布单', sor: 'chat', category: 'request', project: '发布 A',
    since: at('2026-12-15T01:27:33'), streams: [STREAM.zhou], sourceTitle: '会话原文',
    extra: { counterparty: { ref: PERSON.zhou, name: '小周' }, message: '请帮我看下灰度发布单' } }),
  pr214: obligation({ key: 'pr214', conclusion: 'PR #214 修复会话列表排序', sor: 'github-read', category: 'mr', project: '研发项目',
    since: at('2026-12-16T23:22:00'), streams: [STREAM.pr], sourceTitle: '评审请求',
    extra: { counterparty: { ref: 'ref:github/github.com/participant/lin', name: '小林' } } }),
  btc: obligation({ key: 'btc', conclusion: '买入 0.10 BTC', sor: 'paper', category: 'approval', project: '模拟交易',
    since: at('2026-12-16T23:22:00'), streams: [STREAM.trade], sourceTitle: '模拟单',
    extra: { sourceNames: { [STREAM.trade]: '场景包' } } }),
  // prototype/sessions.js appPerson: "你在等 · 压测报告"; the text is the demo's message (scripts/session-model/fixture.mjs).
  loadtest: obligation({ key: 'load-report', conclusion: '压测报告', state: 'waiting_other', sor: 'chat', category: 'waiting', project: '发布 A',
    since: NOW - 3 * 86_400_000, streams: [STREAM.lin], sourceTitle: '会话原文',
    extra: { counterparty: { ref: PERSON.lin, name: '小林' }, message: '三天后给你压测报告。' } }),
  mr23: obligation({ key: 'mr23', conclusion: 'demo/work!23 · 我在等评审', state: 'waiting_other', sor: 'codebase-mr', category: 'mr',
    project: '研发项目', since: at('2026-12-16T23:22:00'), streams: [STREAM.group], sourceTitle: '合并请求',
    extra: { waitingFor: '评审同事' } }),
}

function ledger(r) {
  const { mr17, apr801, weekly, sprint, rollout, pr214, btc, mr23, loadtest } = ITEMS
  r['/api/ledger'] = { ...r['/api/ledger'], pending_me: [mr17, apr801, weekly, sprint, rollout, pr214, btc], waiting_other: [mr23, loadtest] }
  // Each session lists the items whose conversation it holds (Core's episodeIds), so session apps find their tasks.
  const ids = { [ID.lin]: [weekly, sprint, loadtest], [ID.zhou]: [rollout], [ID.group]: [mr17, apr801, mr23], [ID.github]: [pr214], [ID.trade]: [btc] }
  for (const s of r['/api/sessions'].sessions) if (ids[s.id]) s.episodeIds = ids[s.id].map(item => item.id)
}

// prototype/fixture.json edges that Core can express: confirmed links between loops are clues (solid on the canvas).
function clues(r) {
  const { mr17, apr801, weekly, sprint, rollout, pr214, mr23 } = ITEMS
  const loop = item => ({ loopId: item.id, title: item.conclusion, state: item.state, direction: item.direction })
  const clue = (id, title, items) => ({
    id, title, lifecycle: 'open', firstSeenAt: at('2026-12-15T01:22:33'), lastActivityAt: at('2026-12-16T23:22:00'),
    streams: [], anchors: [], openLoops: items.map(loop), relations: [],
  })
  r['/api/clues?limit=100'] = { clues: [
    clue('clue_repo_mr', '同仓库 MR', [mr17, mr23]),
    clue('clue_release_a', '同项目 · 发布 A', [apr801, weekly, sprint, rollout]),
    clue('clue_repo_pr', '同仓库', [mr17, pr214]),
  ] }
}

// prototype/fixture.json runtime.sessions: three code runs. Core has no remote host name, diff stat or "lost" state.
function harness(r) {
  const specs = new Map(r['/api/harness/specs'].specs.map(s => [s.specId, s]))
  const run = (runId, title, goal, state, createdAt, updatedAt, originRef = null) => ({
    runId, owner: OWNER, title, goal, state, originStream: null, originRef, maxDepth: 2, maxChildren: 4, outboxFrozen: false,
    blockedReason: state === 'blocked' ? 'approval' : null, budgetTokens: 200000, usedTokens: 18400, createdAt, updatedAt,
    stoppedAt: state === 'stopped' ? updatedAt : null,
  })
  const session = (sessionId, runId, specId, { cwd, worktreePath = null, branch, diffStat, sandboxTier, state, exitCode = null, summary, createdAt, updatedAt }) => ({
    sessionId, runId, parentSessionId: null, depth: 0, agentSpecId: specId, kind: 'worker', runtimeId: specs.get(specId).runtimeId,
    model: specs.get(specId).model ?? '', providerCeiling: 'normal', role: 'worker', workspaceMode: worktreePath ? 'worktree' : 'inherit',
    cwd, worktreePath, sandboxTier, nativeSessionId: null, bootEpoch: 'parity', pid: null, pgid: null, taintTags: [], maxSensitivity: 'normal',
    autonomy: 'ask', budgetTokens: 200000, usedTokens: 18400, turns: 1, state, blockedReason: state === 'blocked' ? 'approval' : null,
    stopRequestedAt: null, exitCode, summary, createdAt, updatedAt, ...(branch && { branch }), ...(diffStat && { diffStat }),
  })
  const created = at('2026-12-17T01:40:00')
  r['/api/harness/runs'] = {
    ...r['/api/harness/runs'],
    runs: [
      run('run_mr17', 'MR!17 超时重试预审与单测', '在独立 worktree 中预审 demo/work!17 的超时重试改动，定位边界漏洞并补一条竞态单测。', 'blocked', created, at('2026-12-17T02:20:43'), ITEMS.mr17.id),
      run('run_lin', '小林合并请求预核与起草', '归并小林的两条聊天请求，严格按 Hub 注入的签名知识版本起草一条合并回复。', 'stopped', created, at('2026-12-17T02:04:43'), ITEMS.weekly.id),
      run('run_canvas', '排查 SwiftUI Canvas 缩放抖动', '排查 DeskCanvasView 缩放到 75% 时连线标签偏移的根因。', 'stopped', at('2026-12-16T23:50:00'), at('2026-12-17T00:22:43')),
    ],
    sessions: [
      session('hs_mr17', 'run_mr17', SPEC.engineer, { cwd: '/srv/repos/backend-core', worktreePath: '/srv/worktrees/backend-core/mr-17-retry',
        branch: 'wt/mr-17-retry', diffStat: { additions: 14, deletions: 2 },
        sandboxTier: 'seatbelt_rw', state: 'blocked', summary: '补齐竞态单测，等待批准运行 go test', createdAt: created, updatedAt: at('2026-12-17T02:20:43') }),
      session('hs_lin', 'run_lin', SPEC.analyst, { cwd: '/home/demo/workspace/supamec', sandboxTier: 'seatbelt_ro', state: 'stopped', exitCode: 0,
        summary: '合并回复草稿 · 小林', createdAt: created, updatedAt: at('2026-12-17T02:04:43') }),
      session('hs_canvas', 'run_canvas', SPEC.engineer, { cwd: '/home/demo/workspace/supamec', worktreePath: '/home/demo/worktrees/supamec/canvas-zoom',
        branch: 'debug/canvas-zoom',
        sandboxTier: 'seatbelt_ro', state: 'stopped', exitCode: 1, summary: '连接中断', createdAt: at('2026-12-16T23:50:00'), updatedAt: at('2026-12-17T00:22:43') }),
    ],
  }
  r['/api/harness/approvals'] = { approvals: [{
    approvalId: 'appr_mr17', runId: 'run_mr17', sessionId: 'hs_mr17', owner: OWNER, toolName: 'acp.execute', title: 'go test ./pkg/retry/...',
    args: { command: 'go test ./pkg/retry/... -race' }, reason: '在工作树里运行测试需要你批准', source: 'acp', status: 'pending', createdAt: at('2026-12-17T02:20:43'),
  }] }
  for (const [tree, id] of [[TREE.mr17, 'hs_mr17'], [TREE.lin, 'hs_lin'], [TREE.canvas, 'hs_canvas']]) {
    const key = '/api/sessions/' + encodeURIComponent(tree)
    r[key].cwd = r['/api/harness/runs'].sessions.find(s => s.sessionId === id).cwd
  }
}

// The latest briefing, 13:30 the day before the frozen clock (prototype sidebar chip "简报 13:30").
function briefing(r) {
  r['/api/routines/results'] = {
    ...r['/api/routines/results'],
    items: [{
      id: 'res_briefing_1216_1330', routineId: 'rtn_builtin_5981822b92fa389dff59e14a_briefing', agentSpecId: SPEC.chief, sessionId: ID.chief,
      title: '简报', text: '当前 4 项待处理。我已自动帮你折叠并归并了重复催促；目前最需要处理的是发布 A · 小林（2 项合并），可以直接在这里交给助手处理或确认回复。',
      at: at('2026-12-16T13:30:00'), session: true, briefing: false, kind: 'briefing', lines: [],
    }],
  }
}

// Session apps the recording has no detail for (陈默, 模拟交易) carry the prototype's messages.
function details(r) {
  const message = (stream, id, author, name, text, ms, isSelf = false) => ({ id: 'ref:demo/demo/message/' + id, stream, author, name, text, at: ms, isSelf })
  const chen = r['/api/sessions/' + encodeURIComponent(ID.chen)]
  chen.messages = [
    message(STREAM.chen, 'weekly-question', PERSON.chen, '陈默', '周报模板还是上周那个吗？', NOW - 15 * 60_000),
    message(STREAM.chen, 'weekly-reply', 'ref:slack/demo/participant/session-demo-owner', '我', '是的，还是上周那个，链接在频道置顶里。', NOW - 14 * 60_000, true),
  ]
  chen.person = { displayName: '陈默', aliases: [], waitingOnMe: 0, waitingOnThem: 0, received: 1, sent: 1, evidence: [] }
  const trade = r['/api/sessions/' + encodeURIComponent(ID.trade)]
  trade.messages = [message(STREAM.trade, 'btc', 'ref:paper/demo/participant/pack', '场景包', '建议买入 0.10 BTC（模拟单），等你批准。', at('2026-12-16T23:22:00'))]
}

export function work(r) {
  sessions(r)
  ledger(r)
  clues(r)
  harness(r)
  briefing(r)
  details(r)
}
