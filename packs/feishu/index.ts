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
import type { Clock } from '../../core/ports.ts'
import type { ScenarioPack } from '../types.ts'

export {
  buildFeishuRuntimeConnectors,
  FeishuCliSource,
  FeishuReadConnector,
  FeishuWriter,
  ReplayConnector,
}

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

export const feishuPack: ScenarioPack = {
  id: 'feishu',
  displayName: 'Feishu / Lark Collaboration Pack',
  version: '3.0.0',
  description: 'Wraps Feishu read/write/CLI connectors, replay fixture connector, and allowlisted lark-cli read grammars under strict R3 human-approval outbound gates.',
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
      create(opts) {
        const dir = String(opts.dir ?? '')
        const clock = opts.clock as Clock
        return new ReplayConnector(dir, clock)
      },
    },
  ],
  tools: createFeishuPackTools(),
  uiLabels: {
    'pack.feishu.name': 'Feishu / Lark',
    'channel.lark_cli_auto': 'Feishu CLI Auto',
    'channel.larkx_manual': 'Feishu Manual',
    'channel.larkx_auto_risk': 'Feishu Auto Risk',
  },
}
