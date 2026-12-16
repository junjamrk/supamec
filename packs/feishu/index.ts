import { z } from 'zod'
import { commandFor, describe, type Operation } from '../../core/adapters/commands.ts'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import {
  FeishuReadConnector,
  type FeedClient,
  type FeedLease,
} from '../../core/connectors/feishu/connector.ts'
import {
  FeishuWriter,
  type FeishuWriterConfig,
} from '../../core/connectors/feishu/write.ts'
import {
  buildFeishuRuntimeConnectors,
  createFeishuCliTransport,
  FeishuCliSource,
  type FeishuCliSourceConfig,
  type FeishuCliTransport,
} from '../../core/connectors/feishu-cli/connector.ts'
import { ReplayConnector } from '../../core/connectors/replay.ts'
import { opSchema, refSchema, type ActionIntent, type Op, type Ref } from '../../core/domain.ts'
import type { Clock, UserSessionConnector, WriteResult } from '../../core/ports.ts'
import type { ChannelWriter, ScenarioPack } from '../types.ts'

export {
  buildFeishuRuntimeConnectors,
  FeishuCliSource,
  FeishuReadConnector,
  FeishuWriter,
  ReplayConnector,
}

export const FEISHU_DOMAIN_EXCLUSIONS: readonly string[] = [
  '*.feishu.cn',
  '*.larksuite.com',
  '*.larkoffice.com',
  'open.feishu.cn',
]

export const FEISHU_ALLOWED_ACTION_PROTOCOLS: readonly string[] = ['lark:']

const FEISHU_READ_OPS: readonly Operation[] = [
  'chat',
  'mentions',
  'discoverChats',
  'approvals',
  'instance',
  'larkStatus',
  'larkInstance',
  'larkPending',
  'larkRooms',
  'larkHistory',
  'larkExactHistory',
]

export function createFeishuPackTools(): readonly McpShapeTool[] {
  const describeLarkCommand: McpShapeTool<{ operation: string; values?: Record<string, string> }> = {
    name: 'feishu_describe_read_command',
    description: 'Render an allowlisted read-only lark-cli command grammar without executing any network/IM action (R3 safe).',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      operation: z.enum([
        'chat',
        'mentions',
        'discoverChats',
        'approvals',
        'instance',
        'larkStatus',
        'larkInstance',
        'larkPending',
        'larkRooms',
        'larkHistory',
        'larkExactHistory',
      ]),
      values: z.record(z.string(), z.string()).optional(),
    }).strict(),
    execute(input) {
      const op = input.operation as Operation
      if (input.values) {
        const cmd = commandFor(op, input.values)
        return { ok: true, readOnly: true, command: cmd.command, args: cmd.args }
      }
      return { ok: true, readOnly: true, grammar: describe(op) }
    },
  }

  return [describeLarkCommand as McpShapeTool]
}

export function createFeishuReadConnectorFromPack(
  tenant: string,
  settings: { account: string; region: 'feishu' | 'lark'; userId: string; roomIds: 'all' | [string, ...string[]] },
  client: FeedClient,
  lease: FeedLease,
): FeishuReadConnector {
  return new FeishuReadConnector(tenant, settings, client, lease)
}

export function createFeishuCliConnectorFromPack(
  config: FeishuCliSourceConfig,
  transport?: FeishuCliTransport,
): FeishuCliSource {
  return new FeishuCliSource(config, transport ?? createFeishuCliTransport(config.profile))
}

export function createFeishuWriterFromPack(
  config: FeishuWriterConfig,
): FeishuWriter {
  return new FeishuWriter(config)
}

function resolveOpFromIntent(intent: ActionIntent): Op | null {
  if (intent.op) return intent.op
  const rawOp = intent.payload?.op
  if (rawOp) {
    const parsed = opSchema.safeParse(rawOp)
    if (parsed.success) return parsed.data
  }
  const text = typeof intent.payload?.text === 'string' ? intent.payload.text : undefined
  if (text !== undefined) {
    return { kind: intent.kind === 'reply' ? 'reply' : 'send', text }
  }
  return null
}

function makeFeishuChannelWriter(
  channelId: string,
  displayName: string,
  connector?: Pick<UserSessionConnector, 'write' | 'reconcile'>,
): ChannelWriter {
  return {
    channelId,
    displayName,
    async write(intent, grant): Promise<WriteResult> {
      if (!grant || !grant.trim()) return { state: 'denied' }
      if (!connector) return { state: 'unsupported' }
      const targetRef = refSchema.safeParse(intent.target)
      const op = resolveOpFromIntent(intent)
      if (!targetRef.success || !op) return { state: 'denied' }
      const idempotencyKey = intent.idempotencyKey ?? `feishu:${channelId}:${targetRef.data}`
      return connector.write(targetRef.data as Ref, op, idempotencyKey, grant)
    },
    async reconcile(idempotencyKey) {
      if (!connector) return { state: 'unknown' }
      return connector.reconcile(idempotencyKey)
    },
  }
}

export function createFeishuChannelWriters(opts?: {
  cliConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  larkxConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
}): ChannelWriter[] {
  return [
    makeFeishuChannelWriter('feishu_cli', 'Feishu Official CLI', opts?.cliConnector),
    makeFeishuChannelWriter('feishu_larkx', 'Feishu Larkx', opts?.larkxConnector),
    makeFeishuChannelWriter('lark_cli_auto', 'Feishu CLI Auto', opts?.cliConnector),
    makeFeishuChannelWriter('larkx_manual', 'Feishu Manual', opts?.larkxConnector),
    makeFeishuChannelWriter('larkx_auto_risk', 'Feishu Auto Risk', opts?.larkxConnector),
  ]
}

export function createFeishuPack(opts?: {
  cliConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  larkxConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
}): ScenarioPack {
  return {
    id: 'feishu',
    displayName: 'Feishu / Lark Collaboration Pack',
    version: '4.0.0',
    description: 'Wraps Feishu read/write/CLI connectors, replay fixture connector, domain exclusions, and allowlisted lark-cli read grammars under strict R3 human-approval outbound gates.',
    channels: [
      {
        channelId: 'lark_cli_auto',
        kind: 'im',
        displayName: 'Feishu CLI Auto',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'larkx_manual',
        kind: 'im',
        displayName: 'Feishu Manual',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'larkx_auto_risk',
        kind: 'im',
        displayName: 'Feishu Auto Risk',
        requiresRedlineCheck: true,
      },
    ],
    channelWriters: createFeishuChannelWriters(opts),
    categories: [
      { id: 'approval', label: 'Approval', description: 'Feishu approval workflows' },
      { id: 'request', label: 'Request', description: 'Direct requests and mentions' },
      { id: 'commitment', label: 'Commitment', description: 'Promises made or owed in chat' },
      { id: 'waiting', label: 'Waiting', description: 'Pending peer response' },
    ],
    commands: FEISHU_READ_OPS.map(op => ({
      id: op,
      description: describe(op),
      readOnly: true,
      operation: op,
    })),
    recognizers: [],
    capabilities: [],
    connectors: [
      {
        id: 'feishu-read',
        displayName: 'Feishu Read Connector',
        kind: 'im',
      },
      {
        id: 'feishu-cli',
        displayName: 'Feishu Official CLI Connector',
        kind: 'im',
      },
      {
        id: 'feishu-replay',
        displayName: 'Feishu Replay Fixture Connector',
        kind: 'replay',
        create(createOpts) {
          const dir = String(createOpts.dir ?? '')
          const clock = createOpts.clock as Clock
          return new ReplayConnector(dir, clock)
        },
      },
    ],
    tools: createFeishuPackTools(),
    agentPresets: [
      {
        specId: 'feishu-comms-assistant',
        name: 'Feishu Comms Assistant',
        role: 'comms',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        sendMode: 'strict',
        effort: 'medium',
        systemPrompt: 'Triage Feishu/Lark messages, draft clear replies behind OutboundGate, and never bypass human approval.',
        tools: ['feishu_describe_read_command', 'search_events', 'get_thread', 'create_draft'],
      },
    ],
    routines: [
      {
        routineId: 'feishu.sla_due',
        kind: 'sla_due',
        title: 'Monitor Feishu pending approvals and direct mentions SLA',
        scheduleExpr: '*/15 * * * *',
        match: { source: 'feishu', category: 'approval' },
        agentSpecId: 'feishu-comms-assistant',
        enabled: true,
      },
    ],
    policyDefaults: {
      isolatedDomainExclusions: FEISHU_DOMAIN_EXCLUSIONS,
      allowedActionProtocols: FEISHU_ALLOWED_ACTION_PROTOCOLS,
    },
    uiPanels: [
      { id: 'feishu.inbox', title: 'Feishu Inbox', route: '/feishu/inbox', order: 10 },
    ],
    uiLabels: {
      'pack.feishu.name': 'Feishu / Lark',
      'channel.lark_cli_auto': 'Feishu CLI Auto',
      'channel.larkx_manual': 'Feishu Manual',
      'channel.larkx_auto_risk': 'Feishu Auto Risk',
    },
  }
}

export const feishuPack: ScenarioPack = createFeishuPack()
