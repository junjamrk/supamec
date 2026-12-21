// The dock, each assistant's page and the one setup sheet: /api/harness/specs, /api/runtimes/probe, /api/routines, /api/routines?by=…
// and the detail responses of the assistant and superagent sessions.
// Content: prototype/sessions.js SETUPS and AUTOS, fixture.json runtime.runtimes (versions, binaries, recent directories).
import { ID, NOW, SPEC } from './ids.mjs'

const ZONE = 'Asia/Shanghai'
// Skill names of the prototype's brain (sessions.js SKILLS). /api/skills derives enabledFor from these lists.
const SHARED = ['weekly-report-reply', 'computer-use']

// prototype/sessions.js SETUPS, keyed by spec. The dock order is the prototype's: 工程师, 分析师, 研究员.
const SPECS = {
  [SPEC.chief]: {
    runtimeId: 'internal', model: '', memoryScope: 'owner', autonomy: 'ask',
    systemPrompt: '替我盯住所有会话；只在需要我的时候出声。',
    skills: [...SHARED, 'release-checklist', 'code-review', 'skill-creator', 'paper-order-rules'],
  },
  [SPEC.engineer]: {
    runtimeId: 'acp:codex', model: '', memoryScope: 'work', autonomy: 'ask',
    systemPrompt: '写代码、跑检查；改动先给我看 Diff。', skills: [...SHARED, 'skill-creator', 'release-checklist'],
    command: '~/.nvm/versions/node/v24.15.0/bin/codex', defaultCwd: '~/workspace/supamec',
  },
  [SPEC.analyst]: {
    runtimeId: 'acp:claude-code', model: 'Fable', memoryScope: 'work', autonomy: 'ask',
    systemPrompt: '只做分析，帮我把问题想清楚；不动手改东西。', skills: [...SHARED, 'code-review'],
    command: '~/.local/bin/claude', defaultCwd: '~/workspace/supamec',
  },
  [SPEC.researcher]: {
    runtimeId: 'acp:opencode', model: 'Opus', memoryScope: 'run', autonomy: 'ask',
    systemPrompt: '做调研：先查一手资料，结论带出处。', skills: SHARED,
    command: '~/.nvm/versions/node/v24.15.0/bin/opencode', defaultCwd: '~/workspace/supamec',
  },
}

function specs(r) {
  const recorded = new Map(r['/api/harness/specs'].specs.map(s => [s.specId, s]))
  r['/api/harness/specs'].specs = Object.entries(SPECS).map(([id, patch]) => ({ ...recorded.get(id), ...patch }))
}

// Use the prototype's versions on the current probe and program-list wire formats.
const VERSIONS = { 'acp:codex': '0.172.0', 'acp:claude-code': '2.1.335', 'acp:opencode': '1.3.13' }

function probe(r) {
  const p = r['/api/runtimes/probe']
  const template = Object.values(p.runtimes)[0]
  p.runtimes = Object.fromEntries(Object.entries(VERSIONS).map(([id, version]) => [id, { ...template, version }]))
  p.providers.local_seatbelt.displayName = 'Seatbelt (macOS)'
  for (const program of p.programs) {
    const runtimeId = 'acp:' + program.id
    const spec = Object.entries(SPECS).find(([, row]) => row.runtimeId === runtimeId)
    if (spec) Object.assign(program, { specId: spec[0], version: VERSIONS[runtimeId] })
  }
  r['/api/runtimes/programs'] = { programs: p.programs }
}

// prototype/sessions.js AUTOS, in its order. The chief's three are Core's built-in automations (automation-catalog.ts).
const chiefOwn = (builtin, title, scheduleExpr, instructions) => ({
  agentSpecId: SPEC.chief, kind: 'cron', title, scheduleExpr, match: { builtin, timeZone: ZONE },
  plan: { instructions, runsIn: { kind: 'new' }, resultsTo: { session: true, briefing: false }, silentWhenIdle: true, origin: 'builtin' },
})
const AUTOS = [
  ['briefing', chiefOwn('briefing', 'Briefing', '09:00,13:30,18:30',
    'Summarize new requests, people waiting for me, deadlines at risk, suggestions and automation results since the last briefing. Link each line to its session.')],
  ['look_around', chiefOwn('look_around', 'Look around', '0 */4 * * 1-5',
    'Review recent activity in read-only mode. Flag new opportunities to help in Suggestions. Never send messages or make changes.')],
  ['dream', chiefOwn('dream', 'Brain upkeep', '03:00',
    'Consolidate recent knowledge overnight. Record reversible changes in Brain learning activity.')],
  ['pre_market', {
    agentSpecId: SPEC.researcher, kind: 'cron', title: '开盘前检查', scheduleExpr: '15 9 * * 1-5', match: { timeZone: ZONE },
    plan: {
      instructions: '开盘前核对模拟账户的持仓与风控线，有需要处理的就在「模拟交易」里提出。',
      runsIn: { kind: 'session', sessionId: ID.trade }, resultsTo: { session: true, briefing: true }, silentWhenIdle: false, origin: 'pack',
    },
  }],
  ['review_prs', {
    agentSpecId: SPEC.engineer, kind: 'cron', title: '等我评审的 PR', scheduleExpr: '0 10 * * 1-5', match: { timeZone: ZONE },
    plan: {
      instructions: '列出等我评审的 PR，每条写明改了什么、风险在哪。',
      runsIn: { kind: 'session', sessionId: ID.github }, resultsTo: { session: true, briefing: true }, silentWhenIdle: true, origin: 'owner',
    },
  }],
]

function routines(r) {
  const base = r['/api/routines'].items[0]
  const items = AUTOS.map(([key, routine]) => ({
    ...base, ...routine, routineId: routine.plan.origin === 'builtin' ? base.routineId.replace(/briefing$/, key) : 'rtn_' + key,
    state: 'active', createdAt: NOW, updatedAt: NOW,
  }))
  r['/api/routines'] = { items }
  for (const spec of Object.values(SPEC)) r['/api/routines?by=' + spec] = { items: items.filter(row => row.agentSpecId === spec) }
}

// The detail responses carry the same session rows as the list.
function details(r) {
  const rows = new Map(r['/api/sessions'].sessions.map(s => [s.id, s]))
  for (const id of [ID.chief, ID.engineer, ID.analyst, ID.researcher]) {
    const key = '/api/sessions/' + encodeURIComponent(id)
    if (r[key] && rows.has(id)) r[key].session = rows.get(id)
  }
}

export function assistants(r) {
  specs(r)
  probe(r)
  routines(r)
  details(r)
}
