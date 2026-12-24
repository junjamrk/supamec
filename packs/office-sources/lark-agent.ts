import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { defineSource, parseRef, type SourceAdapter } from '../../core/sdk/index.ts'
import { feedConfig, type FeedClient } from '../feishu/connectors/feishu/connector.ts'
import { createLazyLarkxReadConnector } from '../feishu/connectors/feishu/live.ts'
import { normalizeFeishuRow } from '../feishu/connectors/feishu/normalize.ts'
import { loadAccountClient, readTransport, type Lark } from '../feishu/connectors/feishu/transport.ts'
import { officeSession } from './session.ts'
import { localLogin } from './setup.ts'

type AgentClient = FeedClient & Pick<Lark, 'send'>
type Settings = Parameters<typeof loadAccountClient>[0]
type AgentFactory = (settings: Settings) => AgentClient | Promise<AgentClient>

export const LARK_AGENT_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'feishu.larkagentx',
  platform: 'feishu',
  name: 'LarkAgentX',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    { key: 'account', label: 'LarkAgentX account', kind: 'text', required: true, secret: false, defaultValue: 'default', placeholder: 'default' },
    { key: 'tenant', label: 'Tenant label', kind: 'text', required: false, secret: false, defaultValue: 'local' },
  ],
  itemSchema: {
    idField: 'id',
    statusField: 'status',
    refField: 'ref',
    titleField: 'title',
    bodyField: 'text',
    occurredAtField: 'occurredAt',
  },
  risk: {
    level: 'high',
    readOnly: false,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Unofficial web protocol. LarkAgentX has no license file. Use may violate service terms and lead to account suspension.',
  },
  trusted: true,
  localOnly: false,
  sessionProjection: {
    unit: 'per-stream',
    surface: 'builtin:conversation',
    supportsOutboundReply: true,
    supportedActions: ['send', 'reply'],
  },
}

export function createLarkAgentSource(factory?: AgentFactory, local: Partial<Omit<Settings, 'account'>> = {}): SourceAdapter {
  const connectorId = 'feishu-read'
  const settings = (account: string) => ({
    account, home: local.home ?? join(homedir(), '.larkx'), python: local.python ?? 'python3',
  })
  const read = factory ?? readTransport
  const login = localLogin({
    connectorId, field: 'account', label: 'LarkAgentX account', placeholder: 'default',
    selector: feedConfig.shape.account,
    hint: 'Use your own LarkAgentX installation and sign in with lark auth qr. The unofficial client can put your account at risk.',
    async identify(account) {
      const client = await read(settings(account))
      try {
        const user = await client.me()
        if (!user.hasLogin || user.account !== account) throw new Error('Account unavailable')
        return { id: feedConfig.shape.userId.parse(user.userId), realm: feedConfig.shape.region.parse(user.region) }
      } finally { client.close?.() }
    },
  })

  return defineSource({
    id: 'feishu.larkagentx', connectorId, platform: 'feishu', name: 'LarkAgentX', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: false },
    risk: { level: 'high', note: 'Unofficial web protocol. LarkAgentX has no license file. Use may violate service terms and lead to account suspension.' },
    trusted: true,
    localOnly: false,
    declaration: LARK_AGENT_SOURCE_DECLARATION,
    setup: login.setup,
    async connect(ctx) {
      if (!ctx.live && !factory) throw new Error('Live LarkAgentX access disabled')
      const { profile: account, id: userId, realm, active } = login.binding(ctx)
      const region = feedConfig.shape.region.parse(realm)
      const { tenant, roomIds, botIds } = z.object({
        tenant: z.string().trim().min(1).default('local'),
        roomIds: feedConfig.shape.roomIds.default('all'),
        botIds: z.array(feedConfig.shape.userId).optional(),
      }).parse(ctx.config ?? {})
      const options = settings(account)
      const client = await read(options)
      const reader = createLazyLarkxReadConnector({
        ...options, tenant, userId, region, roomIds, botIds, client,
        ...(factory ? { lease: () => () => {} } : {}),
      })
      return officeSession({ reader, active, deliver: !ctx.writeEnabled ? undefined : async (target, text, _key, signal) => {
        const chat = parseRef(target).nativeId
        const writer = await (factory ?? loadAccountClient)(options)
        let messageId: string
        try {
          const fresh = await writer.me()
          if (signal.aborted || !active() || !fresh.hasLogin || fresh.account !== account ||
              fresh.userId !== userId || fresh.region !== region) return null
          const sent = await writer.send(chat, { markdown: text })
          messageId = feedConfig.shape.userId.parse(sent.messageId)
        } finally {
          if (writer !== client) writer.close?.()
        }
        return async () => {
          const rows = await client.messages(chat, { limit: 50 })
          const matches = rows.filter(row => row.chat_id === chat && row.msg_id === messageId)
          if (matches.length === 1) return normalizeFeishuRow(matches[0], { tenant, ownerId: userId })
        }
      } })
    },
  })
}
