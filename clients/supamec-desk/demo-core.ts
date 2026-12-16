import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const origEmit = Server.prototype.emit
Server.prototype.emit = function (event: string | symbol, ...args: unknown[]) {
  if (event === 'request' && process.env.SUPAMEC_DEMO_LOG_HTTP !== '0') {
    const req = args[0] as IncomingMessage
    const res = args[1] as ServerResponse
    const ua = req.headers['user-agent'] ?? ''
    if (req.url === '/api/notifications/events') {
      console.log(`[http] OPEN ${req.method} ${req.url} ua=${JSON.stringify(ua)}`)
    }
    res.once('finish', () => {
      console.log(`[http] ${req.method} ${req.url} ${res.statusCode} ua=${JSON.stringify(ua)}`)
    })
  }
  return origEmit.apply(this, [event, ...args])
}
import { createPersonalHost } from '../../core/tools/approvals.ts'
import { codebaseSource } from '../../core/adapters/codebase-source.ts'
import { HttpModel } from '../../core/model/structured.ts'
import { SystemClock, VirtualClock, type Clock } from '../../core/clock.ts'
import type { FeedClient } from '../../core/connectors/feishu/connector.ts'
import type { ApprovalTransport, ChatTransport } from '../../core/adapters/approval-cli.ts'
import type { MRTransport } from '../../core/adapters/codebase-cli.ts'
import type { ChatLine } from '../../core/derive/chat-intake.ts'
import type { HistoryMessage, MessageEvent } from '@byted/lark-chat-ops'

const token = process.env.SUPAMEC_CORE_TOKEN || 'supamec-demo-preview'
const port = Number(process.env.SUPAMEC_DEMO_PORT || '8765')
const hour = 3_600_000
const realNow = Date.now()
const seedStart = realNow - 3 * hour // e.g. ~13:20 +08:00, before 14:00 briefing slot
const created49hAgo = realNow - 49 * hour
const created5hAgo = realNow - 5 * hour

const rootDir = mkdtempSync(join(tmpdir(), 'supamec-demo-'))
const stateDir = join(rootDir, 'state')
const repoDir = join(rootDir, 'policy-repo')
const keyDir = join(rootDir, 'keys')
execFileSync('mkdir', ['-p', stateDir, repoDir, keyDir])

const signingKey = join(keyDir, 'decider_ed25519')
execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signingKey], { stdio: 'ignore' })
const publicKey = readFileSync(signingKey + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: '项目负责人',
  GIT_AUTHOR_EMAIL: 'decider@example.test',
  GIT_COMMITTER_NAME: '项目负责人',
  GIT_COMMITTER_EMAIL: 'decider@example.test',
  GIT_AUTHOR_DATE: new Date(realNow - 7 * 24 * hour).toISOString(),
  GIT_COMMITTER_DATE: new Date(realNow - 7 * 24 * hour).toISOString(),
}
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).trim()

git('init', '-q', '-b', 'main')
writeFileSync(
  join(repoDir, '项目约定.md'),
  [
    '# 发布与研发协作手册',
    '',
    '## 审批',
    '',
    '- 提醒时限：48 小时',
    '',
    '## 聊天跟进',
    '',
    '- 提醒时限：48 小时',
    '',
    '## 评审跟进',
    '',
    '- 提醒时限：48 小时',
    '',
    '## 作者跟进',
    '',
    '- 提醒时限：24 小时',
    '',
  ].join('\n'),
)
git('add', '-A')
git('-c', 'gpg.format=ssh', '-c', `user.signingkey=${signingKey}`, 'commit', '-S', '-qm', 'Confirm 48h response agreements')

const baseAgreement = {
  repository: repoDir,
  path: '项目约定.md',
  refspec: 'refs/heads/main',
  signers: [publicKey],
}

// Hybrid clock: virtual during startup seeding, then smooth wall clock for real UI interaction.
const vclock = new VirtualClock(seedStart)
const wall = new SystemClock()
let liveMode = false
let liveAnchorMs = seedStart
let liveWallStart = Date.now()
const clock: Clock = {
  now: () => (liveMode ? new Date(liveAnchorMs + (Date.now() - liveWallStart)) : vclock.now()),
  schedule: (delay, task) => (liveMode ? wall.schedule(delay, task) : vclock.schedule(delay, task)),
}

const me = '100000'
const lin = '200000'
const zhou = '210000'
const argusBot = '333333'
const linRoom = '300000'
const zhouRoom = '400000'
const releaseGroup = '222222'
const names: Record<string, string> = {
  [me]: '我',
  [lin]: '小林',
  [zhou]: '小周',
  [argusBot]: 'Argus 机器人',
}

type Row = HistoryMessage & { create_time: number; sender_name: string }
const rooms: Record<string, Row[]> = { [linRoom]: [], [zhouRoom]: [], [releaseGroup]: [] }
let nextMsg = 500000
const pushRow = (room: string, author: string, text: string, whenMs: number, extra: Partial<Row> = {}): Row => {
  const r: Row = {
    msg_id: String(nextMsg++),
    position: rooms[room]!.length + 1,
    from_id: author,
    chat_id: room,
    scope: '',
    anchor: '',
    msg_type_name: 'TEXT',
    content: text,
    create_time: Math.floor(whenMs / 1000),
    sender_name: names[author] ?? author,
    ...extra,
  }
  rooms[room]!.push(r)
  return r
}

pushRow(linRoom, lin, '请帮我核对周报里的发布指标', created49hAgo)
pushRow(linRoom, me, '收到，你发我最新一版数据表链接了吗？', created49hAgo + 10 * 60_000)
pushRow(linRoom, lin, '请帮我核对下周迭代排期', created5hAgo)
pushRow(zhouRoom, zhou, '请帮我看下灰度发布单', created49hAgo + 5 * 60_000)
pushRow(releaseGroup, zhou, '下午三点前我们把 demo/work!17 的评审结论同步一下', created5hAgo + 15 * 60_000)
pushRow(releaseGroup, argusBot, '[卡片] Argus 自动修复 MR 待合入提醒', created49hAgo + 2 * 60_000, {
  msg_type_name: 'CARD',
  content: JSON.stringify({
    header: { title: { tag: 'plain_text', content: 'Argus 自动修复 MR 待合入提醒' } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: '仓库：demo/work\n分支：autofix/retry-guard' } },
      {
        tag: 'action',
        actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '查看 MR' }, url: 'https://code.example.test/demo/work/merge_requests/17' },
        ],
      },
    ],
  }),
})

let liveListenerReady = false
const feedClient: FeedClient = {
  me: async () => ({ account: 'demo', region: 'feishu', hasLogin: true, userId: me }),
  chats: async () => [
    { chatId: linRoom, name: '小林', type: 1, lastPosition: rooms[linRoom]!.length },
    { chatId: zhouRoom, name: '小周', type: 1, lastPosition: rooms[zhouRoom]!.length },
    { chatId: releaseGroup, name: '发布 A 工作群', type: 2, lastPosition: rooms[releaseGroup]!.length },
  ],
  history: async (id, { start: pos, count = 1 } = {}) => {
    const rows = rooms[id] ?? []
    return pos === undefined ? rows.slice(-count) : rows.filter(r => r.position >= pos && r.position < pos + count)
  },
  messages: async (id, { limit = 50 } = {}) => (rooms[id] ?? []).slice(-limit),
  async *listen({ signal } = {}) {
    liveListenerReady = true
    await new Promise<void>(resolve => {
      if (signal?.aborted) { resolve(); return }
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  },
}

const modelConfig = { endpoint: 'http://127.0.0.1/v1/chat/completions', model: 'synthetic-demo', firstParty: true }
const classifier = new HttpModel(modelConfig, async (_url, init) => {
  const ctx = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { new: ChatLine[] }
  const items = ctx.new.flatMap(l =>
    !l.own && l.text.startsWith('请帮我')
      ? [{ kind: 'request', anchor: l.id, refersTo: null, summary: l.text.slice(3), quote: l.text, counterparty: l.author, dueAt: null }]
      : [],
  )
  return Response.json({ choices: [{ message: { content: JSON.stringify({ items }) } }] })
})

let apr808Transferred = false
const identityPayload = {
  appId: 'cli_demo',
  identities: {
    user: {
      available: true,
      openId: 'ou_owner',
      grantedAt: new Date(realNow - 5 * 24 * hour).toISOString(),
      scope: 'approval:task:read approval:instance:read im:chat:readonly im:message:readonly',
    },
  },
}

const approvalTransport: ApprovalTransport = async cmd => {
  if (cmd.kind === 'status') return identityPayload
  if (cmd.kind === 'pending') {
    return {
      has_more: false,
      tasks: [
        { instance_code: 'APR_801', definition_code: 'DEF_RELEASE', topic: '1', status: '1', user_id: 'ou_owner' },
        ...(apr808Transferred ? [] : [{ instance_code: 'APR_808', definition_code: 'DEF_RELEASE', topic: '1', status: '1', user_id: 'ou_owner' }]),
      ],
    }
  }
  if (cmd.code === 'APR_801') {
    return {
      instance_code: 'APR_801',
      definition_code: 'DEF_RELEASE',
      status: 'PENDING',
      start_time: String(created49hAgo),
      tasks: [{ id: 'task_801', user_id: 'ou_owner', status: 'PENDING', start_time: String(created49hAgo) }],
    }
  }
  return {
    instance_code: 'APR_808',
    definition_code: 'DEF_RELEASE',
    status: 'PENDING',
    start_time: String(created5hAgo),
    tasks: apr808Transferred
      ? [
          { id: 'task_808_1', user_id: 'ou_owner', status: 'TRANSFERRED', start_time: String(created5hAgo), end_time: String(seedStart + 5 * 60_000) },
          { id: 'task_808_2', user_id: 'ou_colleague', status: 'PENDING', start_time: String(seedStart + 5 * 60_000) },
        ]
      : [{ id: 'task_808_1', user_id: 'ou_owner', status: 'PENDING', start_time: String(created5hAgo) }],
  }
}

const mrTransport: MRTransport = async cmd => {
  if (cmd.kind === 'identity') {
    return { User: { Id: '10', TenantId: '0', Status: 'active', Type: 'personal' } }
  }
  if (cmd.kind === 'search') {
    if (cmd.query === 'review') {
      return {
        merge_requests: [{ Id: '1017', Number: 17, TargetRepoId: '101', Status: 'open', CreatedBy: { Id: '20' } }],
        next_page_token: null,
      }
    }
    return {
      merge_requests: [{ Id: '1023', Number: 23, TargetRepoId: '101', Status: 'open', CreatedBy: { Id: '10' } }],
      next_page_token: null,
    }
  }
  if (cmd.kind === 'mr') {
    if (cmd.iid === '17') {
      return {
        repository: { path: 'demo/work', id: '101' },
        merge_request: {
          Id: '1017',
          Number: 17,
          TargetRepoId: '101',
          Status: 'open',
          CreatedBy: { Id: '20' },
          CreatedAt: new Date(created49hAgo).toISOString(),
          UpdatedAt: new Date(created49hAgo + hour).toISOString(),
        },
      }
    }
    return {
      repository: { path: 'demo/work', id: '101' },
      merge_request: {
        Id: '1023',
        Number: 23,
        TargetRepoId: '101',
        Status: 'open',
        CreatedBy: { Id: '10' },
        CreatedAt: new Date(created5hAgo).toISOString(),
        UpdatedAt: new Date(created5hAgo + 30 * 60_000).toISOString(),
      },
    }
  }
  if (cmd.mrId === '1017') {
    return {
      repository: { path: 'demo/work', id: '101' },
      reviewers: [
        { Id: '10', User: { Id: '10' }, System: false, PendingEffectiveApprover: true },
        { Id: '21', User: { Id: '21' }, System: false, PendingEffectiveApprover: false },
      ],
    }
  }
  return {
    repository: { path: 'demo/work', id: '101' },
    reviewers: [{ Id: '21', User: { Id: '21' }, System: false, PendingEffectiveApprover: true }],
  }
}

const chatTransport: ChatTransport = async cmd => {
  if (cmd.kind === 'status') return identityPayload
  if (cmd.kind === 'rooms') {
    return {
      has_more: false,
      chats: [
        { chat_id: 'oc_demo_lin', name: '小林', chat_mode: 'p2p', chat_status: 'normal' },
        { chat_id: 'oc_demo_zhou', name: '小周', chat_mode: 'p2p', chat_status: 'normal' },
        { chat_id: 'oc_demo_group', name: '发布 A 工作群', chat_mode: 'group', chat_status: 'normal' },
      ],
    }
  }
  const byRoom: Record<string, Array<{ id: string; senderId: string; name: string; text: string; at: number; pos: string }>> = {
    oc_demo_lin: [
      { id: 'om_lin_3', senderId: 'ou_lin', name: '小林', text: '请帮我核对下周迭代排期', at: created5hAgo, pos: '3' },
      { id: 'om_lin_2', senderId: 'ou_owner', name: '我', text: '收到，你发我最新一版数据表链接了吗？', at: created49hAgo + 10 * 60_000, pos: '2' },
      { id: 'om_lin_1', senderId: 'ou_lin', name: '小林', text: '请帮我核对周报里的发布指标', at: created49hAgo, pos: '1' },
    ],
    oc_demo_zhou: [
      { id: 'om_zhou_1', senderId: 'ou_zhou', name: '小周', text: '请帮我看下灰度发布单', at: created49hAgo + 5 * 60_000, pos: '1' },
    ],
    oc_demo_group: [
      { id: 'om_grp_2', senderId: 'ou_zhou', name: '小周', text: '下午三点前我们把 demo/work!17 的评审结论同步一下', at: created5hAgo + 15 * 60_000, pos: '2' },
      { id: 'om_grp_1', senderId: 'ou_bot', name: 'Argus 机器人', text: '[卡片] Argus 自动修复 MR 待合入提醒 · demo/work!17', at: created49hAgo + 2 * 60_000, pos: '1' },
    ],
  }
  const rows = byRoom[cmd.room] ?? []
  return {
    has_more: false,
    messages: rows.map(m => ({
      chat_id: cmd.room,
      message_id: m.id,
      msg_type: 'text',
      content: m.text,
      create_time: new Date(m.at).toISOString(),
      message_position: m.pos,
      deleted: false,
      sender: { id: m.senderId, id_type: 'open_id', name: m.name, sender_type: m.senderId === 'ou_bot' ? 'app' : 'user' },
    })),
  }
}

const config = {
  owner: 'demo-owner',
  profile: 'demo',
  tenant: 'demo',
  appId: 'cli_demo',
  openId: 'ou_owner',
  stateDirectory: stateDir,
  port,
  discoveryIntervalMs: 15 * 60_000,
  accountChats: true,
  briefing: {
    timeZone: 'Asia/Shanghai',
    times: ['09:30', '14:00', '19:00'],
    watchProjects: ['研发项目'],
  },
  larkx: {
    account: 'demo',
    region: 'feishu' as const,
    userId: me,
    roomIds: [linRoom, zhouRoom, releaseGroup],
    home: '/unused',
    python: '/unused',
  },
  projects: [
    {
      project: '发布 A',
      definitions: ['DEF_RELEASE'],
      agreement: { ...baseAgreement, ref: 'handbook/approval', heading: '审批', field: '提醒时限' },
    },
  ],
  capabilities: [
    {
      name: 'codebase-mr',
      version: '1',
      settings: { userId: '10', tenantId: '0' },
      projects: [
        {
          project: '研发项目',
          repositories: [{ path: 'demo/work', id: '101' }],
          argusCard: { roomId: releaseGroup, authorId: argusBot, origin: 'https://code.example.test' },
          review: { ...baseAgreement, ref: 'handbook/mr-review', heading: '评审跟进', field: '提醒时限' },
          authored: { ...baseAgreement, ref: 'handbook/mr-authored', heading: '作者跟进', field: '提醒时限' },
        },
      ],
    },
  ],
  chatIntake: {
    model: modelConfig,
    rooms: [
      { roomId: linRoom, project: '发布 A', aliases: ['小林'] },
      { roomId: zhouRoom, project: '发布 A', aliases: ['小周'] },
    ],
    agreements: [
      { project: '发布 A', agreement: { ...baseAgreement, ref: 'handbook/chat', heading: '聊天跟进', field: '提醒时限' } },
    ],
  },
}

const engine = createPersonalHost(config, {
  token,
  clock,
  transport: approvalTransport,
  chatTransport,
  feedClient,
  lease: () => () => {},
  classifier,
  registry: [codebaseSource(mrTransport)],
})

const headers = { 'X-SupaMec-Token': token }
const url = await engine.start()

for (let i = 0; i < 300; i++) {
  await new Promise<void>(r => setImmediate(r))
  const feed = (await (await fetch(`${url}/api/account/feed`, { headers })).json()) as { sources: Array<{ ready: boolean }> }
  if (liveListenerReady && feed.sources[0]?.ready) break
}

// Advance virtual time in steps:
// 1) +2m to classify chat requests and record initial APR_808 PENDING snapshot
await vclock.advanceBy(125_000)
// 2) Flip APR_808 to TRANSFERRED, advance +15m for next discovery scan (creates PENDING -> TRANSFERRED history!)
apr808Transferred = true
await vclock.advanceBy(16 * 60_000)
// 3) Advance to real wall clock (crosses 14:00 briefing window + overdue 48h reminders!)
const remaining = Math.max(0, Date.now() - vclock.now().getTime())
if (remaining > 0) await vclock.advanceBy(remaining)

liveAnchorMs = vclock.now().getTime()
liveWallStart = Date.now()
liveMode = true

const ledger = (await (await fetch(`${url}/api/ledger`, { headers })).json()) as Record<string, unknown[]>
const inbox = (await (await fetch(`${url}/api/notifications`, { headers })).json()) as { items: unknown[] }
const briefings = (await (await fetch(`${url}/api/briefings`, { headers })).json()) as { windows: unknown[] }
const chats = (await (await fetch(`${url}/api/account/chats`, { headers })).json()) as { items: unknown[] }

console.log(
  JSON.stringify({
    url,
    ledger: {
      pending_me: (ledger.pending_me ?? []).length,
      waiting_other: (ledger.waiting_other ?? []).length,
      snoozed: (ledger.snoozed ?? []).length,
      done_today: (ledger.done_today ?? []).length,
      life: (ledger.life ?? []).length,
    },
    notifications: inbox.items.length,
    briefingWindows: briefings.windows.length,
    accountChats: chats.items.length,
  }),
)

const shutdown = async () => {
  await engine.stop()
  rmSync(rootDir, { recursive: true, force: true })
  process.exit(0)
}
process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
