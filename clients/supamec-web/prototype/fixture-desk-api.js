// PROTOTYPE: served in place of public/data/desk-api.js by prototype/server.ts.
// The real client reaches its data only through createDeskApi, so this one file turns the whole
// app into a demo: reads return fixture.json, writes succeed without doing anything.

import { isEn } from '/i18n.js'
import { sampleTrees } from '/proto/worktree-sample.js'
import { indexSessions } from '/data/session-model.js'
import { buildWorkspace } from '/data/workspace.js'

let cached
async function bootstrap() {
  cached ??= await (await fetch('/proto/fixture.json', { cache: 'no-store' })).json()
  const data = structuredClone(cached)
  data.meta.fetchedAt = Date.now()
  data.meta.ledgerAvailable = true
  data.connection = { mode: 'local' }
  data.can = { send: true, chief: true, harness: true, specs: true, routines: true, memory: true, rules: true, stop: true }
  // The dock holds your standing assistants, so the demo runtimes carry assistant names.
  const ASSISTANTS = isEn()
    ? { codex: 'Engineer', claude: 'Analyst', opencode: 'Researcher' }
    : { codex: '工程师', claude: '分析师', opencode: '研究员' }
  for (const r of data.runtime.runtimes) r.name = ASSISTANTS[r.preset] ?? r.name
  // Two items from other scenarios, so the clue canvas shows links that cross sessions.
  const like = (fromId, patch) => ({ ...structuredClone(data.episodes.find((e) => e.id === fromId) ?? data.episodes[0]), ...patch, primaryId: patch.id, memberIds: [patch.id] })
  data.episodes.push(
    like('ep_91c66afb5fd6', { id: 'ep_sx_pr214', title: 'GitHub · PR #214 修复会话列表排序', project: '研发项目', person: '小林', ownerLabel: '当前责任人：我', status: 'pending', coreBucket: 'pending_me', stageLabel: '待处理', tag: '评审请求' }),
    like('ep_91c66afb5fd6', { id: 'ep_sx_trade', title: '模拟交易 · 买入 0.10 BTC', project: '模拟交易', person: '场景包', ownerLabel: '当前责任人：我', status: 'pending', coreBucket: 'pending_me', stageLabel: '待处理', tag: '模拟单' }),
  )
  data.edges.push(
    { id: 'sx-clue-lin-pr', from: 'ep_grp_b10fd686bc45', to: 'ep_sx_pr214', kind: 'dashed', label: 'AI 候选 · 同一条线索' },
    { id: 'sx-repo-pr', from: 'ep_2f3c26983dc0', to: 'ep_sx_pr214', kind: 'solid', label: '同仓库' },
  )
  data.agents ??= data.runtime.runtimes.map((r) => ({ id: r.id, name: r.name, role: r.authHint || r.version || 'ACP', img: r.preset === 'custom' ? 'supamec' : r.preset }))
  data.workspace = await buildWorkspace({
    core: { get: async () => ({}) }, connection: data.connection,
    runtime: data.runtime, desk: data, me: { memorySentences: [] }, specs: [],
    raw: { sessions: indexSessions([]), briefings: [], pages: [], routines: [], results: [] },
  })
  data.workspace.sessions.push(...sampleTrees())
  data.workspace.sessionsAvailable = true
  data.workspace.chief.messages = []
  return data
}

export async function createDeskApi() {
  return {
    connection: { mode: 'local' },
    core: {},
    apiGet: (path) => (path === '/desk/bootstrap' ? bootstrap() : Promise.resolve({})),
    apiPost: () => Promise.resolve({ ok: true }),
    watch(_onChange, onState) {
      onState?.(true)
      return () => {}
    },
  }
}

export function confirmRedLinesWithDialog() {
  return Promise.resolve(true)
}
