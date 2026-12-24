import { z } from 'zod'
import { defineSource, formatRef, parseRef, type Change, type SourceAdapter } from '../../core/sdk/index.ts'
import { chatID, profileName } from '../feishu/adapters/lark-read-fields.ts'
import { createLarkCliWriteTransport } from '../feishu/connectors/feishu/write-cli.ts'
import { deriveFeishuIdempotencyKey } from '../feishu/connectors/feishu/write-types.ts'
import { createFeishuCliTransport, FeishuCliSource } from '../feishu/connectors/feishu-cli/connector.ts'
import { normalizeOfficialMessage, officialMessageSchema } from '../feishu/connectors/feishu-cli/normalize.ts'
import { consume, localCli, type CliFactory, type OfficeCli } from './cli.ts'
import { officeSession } from './session.ts'
import { localLogin } from './setup.ts'

const received = z.object({
  chat_id: chatID,
  message_id: officialMessageSchema.shape.message_id,
  chat_type: z.enum(['group', 'p2p']),
  sender_id: z.string().regex(/^ou_[\w-]+$/u),
  create_time: officialMessageSchema.shape.create_time,
  message_type: z.string().min(1),
  content: z.string(),
  parent_id: officialMessageSchema.shape.parent_id,
  root_id: officialMessageSchema.shape.root_id,
})

async function verifyUser(profile: string, cli: OfficeCli) {
  const transport = createFeishuCliTransport(profile, async (tool, args) => {
    const response = await cli.run(tool, [...args, '--verify', '--as', 'user'])
    z.object({ verified: z.literal(true), identity: z.literal('user') }).parse(JSON.parse(response.stdout))
    return response
  })
  const status = await transport.status()
  if (!status.available || !status.grantedAt || !/^ou_[\w-]+$/u.test(status.openId)) throw new Error('User unavailable')
  return { id: status.openId, realm: status.appId }
}

export const FEISHU_CLI_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'feishu.cli',
  platform: 'feishu',
  name: 'Feishu / Lark CLI',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    { key: 'profile', label: 'Lark CLI profile', kind: 'text', required: true, secret: false, defaultValue: 'default', placeholder: 'default' },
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
    level: 'low',
    readOnly: false,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Official CLI using your personal permissions. Cross-tenant messages can fail. Events require app access.',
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

export function createLarkCliSource(factory?: CliFactory): SourceAdapter {
  const connectorId = 'feishu-cli'
  const cliFor = factory ?? localCli
  const login = localLogin({
    connectorId, field: 'profile', label: 'Lark CLI profile', placeholder: 'default', selector: profileName,
    hint: 'Install the official lark-cli and sign in with lark-cli auth login for this profile.',
    identify: profile => verifyUser(profile, cliFor(profile)),
  })

  return defineSource({
    id: 'feishu.cli', connectorId, platform: 'feishu', name: 'Feishu / Lark CLI', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: false },
    risk: { level: 'low', note: 'Official CLI using your personal permissions. Cross-tenant messages can fail. Events require app access.' },
    trusted: true,
    localOnly: false,
    declaration: FEISHU_CLI_SOURCE_DECLARATION,
    setup: login.setup,
    connect(ctx) {
      if (!ctx.live && !factory) throw new Error('Live Lark CLI access disabled')
      const { profile, id: openId, realm: appId, active } = login.binding(ctx)
      const tenant = z.string().trim().min(1).default('local').parse(ctx.config?.tenant)
      const cli = cliFor(profile)
      const transport = createFeishuCliTransport(profile, cli.run)
      const reader = new FeishuCliSource({ profile, tenant, appId, openId, enablePushStream: true }, transport)
      async function* events(_cursor?: string, signal = new AbortController().signal): AsyncGenerator<Change> {
        const member = await reader.me()
        const args = [`--profile=${profile}`, 'event', 'consume', 'im.message.receive_v1', '--as', 'user']
        for await (const { event } of consume(cli, 'lark-cli', [args], signal)) {
          const result = received.safeParse(event)
          if (!result.success) continue
          const row = result.data
          const stream = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: row.chat_id })
          const kind = row.chat_type === 'p2p' ? 'dm' : 'group'
          // Plain event text needs the history envelope. Preserve the actual type for every other block.
          const content = row.message_type === 'text' ? JSON.stringify({ text: row.content }) : row.content
          const change = normalizeOfficialMessage({
            ...row, msg_type: row.message_type,
            sender: { id: row.sender_id, sender_type: row.message_type === 'system' ? 'app' : 'user' },
            body: { content },
          }, { tenant, stream, ownerOpenId: openId })
          if ((await reader.me()).grantVersion !== member.grantVersion) throw new Error('Lark user changed')
          yield { ...change, conversationKind: kind }
        }
      }

      const writer = createLarkCliWriteTransport({ profile, runner: cli.run, readRunner: cli.run })
      return officeSession({ reader, active, events, deliver: !ctx.writeEnabled ? undefined : async (target, text, key) => {
        const chat = parseRef(target).nativeId
        const sentAt = ctx.clock.now().getTime()
        const { messageId } = await writer.send(chat, { markdown: text }, { idempotencyKey: deriveFeishuIdempotencyKey(key) })
        officialMessageSchema.shape.message_id.parse(messageId)
        return async (): Promise<Change | undefined> => {
          // F7 fix: bound exactHistory read-back to a tight window around sentAt AND follow bounded pagination in busy rooms.
          const fromMs = Math.max(0, sentAt - 60_000)
          const toMs = Math.max(sentAt + 60_000, ctx.clock.now().getTime() + 60_000)
          let nextToken: string | undefined
          const seenTokens = new Set<string>()
          for (let pageNum = 0; pageNum < 10; pageNum++) {
            const page = await transport.exactHistory(chat, fromMs, toMs, nextToken)
            const matching = page.items.filter(item => item.message_id === messageId && item.chat_id === chat)
            if (matching.length === 1) return normalizeOfficialMessage(matching[0], { tenant, stream: target, ownerOpenId: openId })
            if (!page.next || seenTokens.has(page.next)) break
            seenTokens.add(page.next)
            nextToken = page.next
          }
        }
      } })
    },
  })
}
