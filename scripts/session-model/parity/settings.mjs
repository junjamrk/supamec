// Settings and market: /api/packs, /api/apps, /api/sources, /api/models/providers, /api/policy/autonomy, /api/mcp/servers, /api/computer.
// Content is prototype/sessions.js PACKS, SOURCE_MARKET, settingsSources, settingsModels, settingsEager and settingsMore,
// carried through the fields Core sends. Each record keeps the shape a real demo Core answered (parity-core.json).

const digest = seed => [...Array(64)].map((_, i) => ((seed.charCodeAt(i % seed.length) + i * 7) % 16).toString(16)).join('')

// Scenario packs. Core lists active packs, then every built-in pack it could enable (core/api/routes/desk.ts:431).
const pack = (id, displayName, description, { trust = 'trusted-worker', version = '1.0.0', enabled = true, uiLabels = {} } = {}) => ({
  id, displayName, trust, version, description, enabled,
  channels: [], categories: [], toolCount: 0, presetCount: 0, hasWebhook: false, uiLabels,
})
const ACTIVE = [
  pack('work', '工作', '把所有 IM 来源里的人和群变成会话'),
  pack('coding', '代码', '一个工作树一个会话，归在代码库下'),
  pack('github', 'GitHub', '自带来源；一个连接一个会话', { version: '4.0.0' }),
  pack('paper', '模拟交易', '自带界面、行情来源和「下模拟单」动作', {
    trust: 'sandboxed-ui', uiLabels: { 'pack.paper.name': '模拟交易', 'action.place-order': '下模拟单' },
  }),
]
const BUILTIN_OFF = [pack('personal-ops', '日程与邮件', '每个日历、每个邮箱一个会话', { enabled: false })]

// The catalog offers one data-only pack the owner has not installed.
const READING_LIST = {
  id: 'reading-list', trust: 'data', name: '阅读清单', description: '只往大脑里送资料，没有动作', version: '1.0.0', author: '社区',
  producerEnabled: false, maxRunsPerHour: 10, agents: [], pollIntervalMs: 60000, permissions: ['observations:read'],
  digest: digest('reading-list'), installed: false, enabled: false, active: false, restartRequired: false, updateAvailable: false,
  journalPath: '',
}

// Sources in the prototype's market order. Four are connected; the rest wait in the market.
const SEND = { history: true, realtime: true, send: true, media: false }
const SOURCES = [
  ['feishu.larkagentx', { connectorId: 'feishu', capabilities: SEND, phase: 'connected', writeEnabled: true }],
  ['feishu.cli', { capabilities: SEND }],
  ['slack.user', { capabilities: SEND, phase: 'connected', writeEnabled: true }],
  ['telegram.user', { capabilities: SEND, phase: 'connected', writeEnabled: true }],
  ['dingtalk.dws', { capabilities: SEND }],
  ['wechat.reader', { capabilities: { history: true, realtime: false, send: false, media: false } }],
  ['wechat.pad', { capabilities: { ...SEND, media: true } }],
  ['wechat.desktop', {}],
  ['github.user', {
    capabilities: { history: true, realtime: false, send: true, media: false }, phase: 'connected', writeEnabled: true,
    account: { id: 'github:you', label: '@you' },
  }],
]

// Three providers with the owner's own keys; the local one is trusted with private content.
const provider = (id, models, extra = {}) => ({
  id, kind: 'openai-compatible', enabled: true, baseUrl: 'https://provider.invalid/v1', wireApi: 'chat',
  defaultModel: null, models, firstParty: false, hasAuth: true, ...extra,
})
const PROVIDERS = [
  provider('提供方 A', ['Opus', 'Fable'], { kind: 'anthropic', wireApi: 'anthropic' }),
  provider('提供方 B', ['Sonnet']),
  provider('本机模型', ['local'], { baseUrl: 'http://127.0.0.1:11434/v1', firstParty: true, hasAuth: false }),
]

const mcp = (id, transport, toolCount, extra) => ({
  id, transport, enabled: true, connected: true, managed: false, toolCount,
  sensitivityCeiling: 'normal', replay: 'safe', requiresApproval: true, ...extra,
})

// Every runtime the prototype's sources need is installed, so none reports a missing dependency.
function sources(r) {
  const recorded = new Map(r['/api/sources'].items.map(s => [s.id, s]))
  r['/api/sources'] = {
    items: SOURCES.map(([id, patch]) => {
      const { missingDependency, ...row } = { ...recorded.get(id), ...patch }
      return row
    }),
  }
}

// The six generic actions keep Core's factory levels; the paper pack adds one action, which asks by default.
function autonomy(r) {
  const policy = r['/api/policy/autonomy']
  const generic = policy.cells.filter(cell => !cell.action.startsWith('scenario.'))
  const order = ['self', 'known_1to1', 'group', 'external'].map(audience => ({
    action: 'scenario.paper.place-order', audience, level: 'ask', configured: 'ask', source: 'factory', cappedBy: [], suggested: null,
  }))
  r['/api/policy/autonomy'] = { ...policy, cells: [...generic, ...order] }
}

export function settings(r) {
  r['/api/packs'] = { items: ACTIVE, available: [...ACTIVE, ...BUILTIN_OFF] }
  r['/api/apps'] = { ...r['/api/apps'], items: [READING_LIST] }
  sources(r)
  r['/api/models/providers'] = { ...r['/api/models/providers'], providers: PROVIDERS }
  // Mac reads setup on launch. Describe this same recorded catalog instead of mixing in the empty demo host.
  const listings = r['/api/sources'].items
  r['/api/setup'] = {
    models: {
      ready: PROVIDERS.some(p => p.hasAuth), activeProvider: PROVIDERS[0].id, model: PROVIDERS[0].models[0],
      providers: PROVIDERS.map(p => ({
        id: p.id, local: new URL(p.baseUrl).hostname === '127.0.0.1', keyStored: p.hasAuth, envKey: false,
      })),
    },
    connectors: { available: listings.length, connected: listings.filter(s => s.phase === 'connected').length },
    timeZone: 'Asia/Shanghai',
  }
  autonomy(r)
  r['/api/mcp/servers'] = {
    servers: [
      mcp('files', 'stdio', 6, { command: 'mcp-files', args: [], sandbox: 'seatbelt', readOnly: true }),
      mcp('search', 'streamable-http', 2, { url: 'https://search.invalid/mcp', hasBearerToken: true }),
    ],
  }
}
