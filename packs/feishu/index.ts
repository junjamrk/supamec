import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  type ActionIntent,
  buildScopedPackChildEnv,
  type CanonicalToolDescriptor,
  type Clock,
  detectCommitmentCues,
  type EgressBroker,
  evaluatePackOutboundSafety,
  extractOpText,
  formatRef,
  type GroundingReceipt,
  hasMentionAllCue,
  type McpShapeTool,
  type Observation,
  type Op,
  opSchema,
  type OutboundDriftWarning,
  outboundKey,
  type PackHostStorePort,
  ReadSlots,
  type Ref,
  refSchema,
  ReplayConnector,
  runScopedPackCommand,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
  type SecretVault,
  type UserSessionConnector,
  type WriteResult,
} from '../../core/sdk/index.ts'
import type { ChannelWriter, BuiltinScenarioPack } from '../types.ts'
import { assertReadOnly, commandFor, describe, registerFeishuReadCommands, type Operation } from './adapters/commands.ts'
import {
  FeishuReadConnector,
  type FeedClient,
  type FeedLease,
} from './connectors/feishu/connector.ts'
import {
  buildFeishuPackRuntimeConnectors,
  createLazyLarkxReadConnector,
  createStreamingFeishuConnector,
  hasLocalLarkxRuntime,
  type LarkxStreamTransport,
  type StreamingFeishuConnectorOptions,
} from './connectors/feishu/live.ts'
import { registerFeishuMessageContextHook } from './connectors/feishu/normalize.ts'
import {
  FeishuWriter,
  type FeishuWriteTransport,
  type FeishuWriterConfig,
} from './connectors/feishu/write.ts'
import {
  buildFeishuRuntimeConnectors,
  createFeishuCliTransport,
  FeishuCliSource,
  type FeishuCliSourceConfig,
  type FeishuCliTransport,
} from './connectors/feishu-cli/connector.ts'
import { registerFeishuDedupeHook } from './connectors/feishu-cli/dedupe.ts'
import { feishuCardHandlers } from './recognizers/card-handlers.ts'
import { feishuRecognizers } from './recognizers/index.ts'

export {
  buildFeishuRuntimeConnectors,
  createLazyLarkxReadConnector,
  createStreamingFeishuConnector,
  FeishuCliSource,
  FeishuReadConnector,
  FeishuWriter,
  hasLocalLarkxRuntime,
  outboundKey as feishuKey,
  ReplayConnector,
}
export type { LarkxStreamTransport, StreamingFeishuConnectorOptions }

export const FEISHU_PACK_AUTHORIZED_DOMAINS: readonly string[] = [
  'open.feishu.cn',
  '*.feishu.cn',
  '*.larksuite.com',
]

export const FEISHU_DOMAIN_EXCLUSIONS: readonly string[] = [
  '*.feishu.cn',
  '*.larksuite.com',
  '*.larkoffice.com',
  'open.feishu.cn',
]

export const FEISHU_ALLOWED_ACTION_PROTOCOLS: readonly string[] = ['lark:']

const FEISHU_READ_OPS: readonly Operation[] = [
  'chat', 'mentions', 'discoverChats', 'approvals', 'instance',
  'larkStatus', 'larkInstance', 'larkPending', 'larkRooms', 'larkHistory', 'larkExactHistory',
]

const feishuReadOperationSchema = z.enum([
  'chat', 'mentions', 'discoverChats', 'approvals', 'instance',
  'larkStatus', 'larkInstance', 'larkPending', 'larkRooms', 'larkHistory', 'larkExactHistory',
])


type FeishuPackTool<I, O> = McpShapeTool<I, O> &
  Pick<
    CanonicalToolDescriptor<I, O>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'selfSandboxed' | 'requiresNetwork' | 'allowedDomains' | 'replay' | 'groundingExtractor'
  >

export interface FeishuReadResult {
  ok: boolean
  readOnly: true
  operation: Operation
  command: string
  args: string[]
  exitCode: number | null
  observation: Observation
  data: unknown
  stderr: string
  groundingReceipts: GroundingReceipt[]
}

export interface FeishuReadExecutorOptions {
  readSlots?: ReadSlots
  cwd?: string
  homeDir?: string
  timeoutMs?: number
  egressBroker?: EgressBroker
  egressSessionToken?: string
  vault?: SecretVault
  sessionTokenSecret?: string
  binaryResolver?: SandboxBinaryResolver
  /** Injectable command runner for tests or NESTED_SEATBELT environments. */
  commandRunner?: SandboxCommandRunner
}

function inferFeishuEntityType(op: Operation): string {
  if (op === 'approvals' || op === 'instance' || op === 'larkInstance' || op === 'larkPending') {
    return 'feishu.approval'
  }
  if (op === 'larkStatus') return 'feishu.auth'
  if (op === 'discoverChats' || op === 'larkRooms') return 'feishu.chat'
  return 'feishu.messages'
}

function inferFeishuIdentifier(op: Operation, values?: Record<string, string>): string {
  return (
    values?.instance
    ?? values?.approvalCode
    ?? values?.chat
    ?? values?.chatId
    ?? values?.profileOption
    ?? 'default'
  )
}

function parseReadStdout(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return { rawText: trimmed }
  }
}

export async function executeFeishuRead(
  input: { operation: Operation; values?: Record<string, string>; pageToken?: string },
  opts: FeishuReadExecutorOptions = {},
): Promise<FeishuReadResult> {
  const cmd = commandFor(input.operation, input.values ?? {}, input.pageToken)
  assertReadOnly(cmd.command, cmd.args)

  const home = opts.homeDir ?? homedir()
  const cwd = opts.cwd ?? process.cwd()
  const timeoutMs = Math.max(1_000, Math.min(60_000, Math.floor(opts.timeoutMs ?? 15_000)))
  const extraAllowRead = [
    join(home, '.lark-cli'),
    join(home, '.config', 'lark-cli'),
  ].filter(p => existsSync(p))

  const execRes = await (opts.readSlots ?? new ReadSlots()).withReadSlot(async () => {
    if (opts.commandRunner) {
      const env = buildScopedPackChildEnv({
        packId: 'feishu',
        readOnly: true,
        homeDir: home,
        loopbackProxyPort: opts.egressBroker?.loopbackPort ?? undefined,
        udsProxySocketPath: opts.egressBroker?.socketPath,
        caCertPath: opts.egressBroker?.caCertPath ?? undefined,
        egressSessionToken: opts.egressSessionToken,
        baseEnv: process.env,
      })
      return opts.commandRunner(cmd.command, cmd.args, { cwd, env, timeoutMs })
    }
    const sb = await runScopedPackCommand({
      packId: 'feishu',
      command: cmd.command,
      args: cmd.args,
      packAuthorizedDomains: FEISHU_PACK_AUTHORIZED_DOMAINS,
      cwd,
      homeDir: home,
      readOnly: true,
      packStateDirs: extraAllowRead,
      timeoutMs,
      egressBroker: opts.egressBroker,
      vault: opts.vault,
      sessionTokenSecret: opts.sessionTokenSecret,
      binaryResolver: opts.binaryResolver,
    })
    return { exitCode: sb.exitCode, stdout: sb.stdout, stderr: sb.stderr }
  })

  const ok = execRes.exitCode === 0
  const data = parseReadStdout(execRes.stdout)
  const observedAt = new Date().toISOString()
  const entityType = inferFeishuEntityType(input.operation)
  const identifier = inferFeishuIdentifier(input.operation, input.values)
  const entityKey = formatRef({
    platform: 'feishu',
    tenant: 'user',
    kind: 'entity',
    nativeId: `${input.operation}:${identifier}`,
  })
  const fields: Record<string, null | string | boolean | number | Array<null | string | boolean | number> | Record<string, never>> = {
    operation: input.operation,
    identifier,
    ok,
    summary: typeof data === 'object' && data !== null ? JSON.stringify(data).slice(0, 400) : String(data ?? ''),
  }

  const observation: Observation = ok
    ? {
        status: 'ok',
        entityKey,
        entityType,
        observedAt,
        source: { capability: 'feishu_read', command: cmd.command, args: cmd.args },
        freshness: { maxAgeSec: 60, swrSec: 60, sieSec: 300 },
        fields,
      }
    : {
        status: 'error',
        entityKey,
        entityType,
        observedAt,
        source: { capability: 'feishu_read', command: cmd.command, args: cmd.args },
        freshness: { maxAgeSec: 60, swrSec: 60, sieSec: 300 },
        fields,
        error: {
          kind: 'unavailable',
          message: execRes.stderr.trim() || `lark-cli exited with ${String(execRes.exitCode)}`,
        },
      }

  const groundingReceipts: GroundingReceipt[] = ok
    ? [{
        kind: 'entity',
        ref: entityKey,
        summary: `feishu_read:${input.operation}:${identifier}`,
      }]
    : []

  return {
    ok,
    readOnly: true,
    operation: input.operation,
    command: cmd.command,
    args: cmd.args,
    exitCode: execRes.exitCode,
    observation,
    data,
    stderr: execRes.stderr,
    groundingReceipts,
  }
}

export function createFeishuPackTools(executorOpts?: FeishuReadExecutorOptions): readonly McpShapeTool[] {
  const readSlots = executorOpts?.readSlots ?? new ReadSlots()
  const feishuRead: FeishuPackTool<
    { operation: Operation; values?: Record<string, string>; pageToken?: string },
    FeishuReadResult
  > = {
    name: 'feishu_read',
    description: 'Execute an allowlisted read-only lark-cli --as user command inside a sandboxed ReadSlotExecutor and return structured Observation + GroundingReceipt[].',
    readOnly: true,
    source: 'pack:feishu',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    selfSandboxed: true,
    requiresNetwork: true,
    allowedDomains: FEISHU_PACK_AUTHORIZED_DOMAINS,
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => res.groundingReceipts ?? [],
    inputSchema: z.object({
      operation: feishuReadOperationSchema,
      values: z.record(z.string(), z.string()).optional(),
      pageToken: z.string().min(1).optional(),
    }).strict(),
    execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        commandRunner?: SandboxCommandRunner
        binaryResolver?: SandboxBinaryResolver
        cwd?: string
        egressBroker?: EgressBroker
        egressSessionToken?: string
      }
      return executeFeishuRead(input, {
        ...executorOpts,
        readSlots,
        cwd: rec.cwd ?? executorOpts?.cwd,
        commandRunner: rec.commandRunner ?? executorOpts?.commandRunner,
        binaryResolver: rec.binaryResolver ?? executorOpts?.binaryResolver,
        egressBroker: rec.egressBroker ?? executorOpts?.egressBroker,
        egressSessionToken: rec.egressSessionToken ?? executorOpts?.egressSessionToken,
      })
    },
  }

  const describeLarkCommand: FeishuPackTool<
    { operation: string; values?: Record<string, string> },
    { ok: true; readOnly: true; command?: string; args?: string[]; grammar?: string }
  > = {
    name: 'feishu_describe_read_command',
    description: 'Render an allowlisted read-only lark-cli command grammar without executing any network/IM action (R3 safe).',
    readOnly: true,
    source: 'pack:feishu',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    replay: 'safe',
    inputSchema: z.object({
      operation: feishuReadOperationSchema,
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

  return [feishuRead as McpShapeTool, describeLarkCommand as McpShapeTool]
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
  if (!config || typeof config !== 'object') {
    throw new TypeError('createFeishuCliConnectorFromPack requires a FeishuCliSourceConfig object')
  }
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

export interface FeishuChannelWriterOptions {
  store?: PackHostStorePort
  driftDb?: unknown
  owner?: string
  nowMs?: () => number
}

function collectFeishuRedLines(base: readonly string[], text: string): string[] {
  const redLines: string[] = [...base]
  if (text) {
    if (detectCommitmentCues(text).length > 0 && !redLines.includes('commitment')) redLines.push('commitment')
    if (hasMentionAllCue(text) && !redLines.includes('large_audience')) redLines.push('large_audience')
  }
  return redLines
}

export function makeFeishuChannelWriter(
  channelId: string,
  displayName: string,
  connector?: Pick<UserSessionConnector, 'write' | 'reconcile'>,
  opts?: FeishuChannelWriterOptions,
): ChannelWriter {
  return {
    channelId,
    displayName,
    previewDiff(intent) {
      const op = resolveOpFromIntent(intent)
      const text = op ? extractOpText(op) : ''
      const redLines = collectFeishuRedLines(intent.redLines, text)
      const payload = (intent.payload ?? {}) as Record<string, unknown>
      const owner = typeof payload.owner === 'string' && payload.owner.trim() ? payload.owner.trim() : (opts?.owner ?? 'owner')
      const situationId = typeof payload.situationId === 'string' && payload.situationId.trim()
        ? payload.situationId.trim()
        : (typeof payload.contextScopeKey === 'string' && payload.contextScopeKey.trim() ? payload.contextScopeKey.trim() : undefined)
      const nowMs = typeof payload.nowMs === 'number' ? payload.nowMs : (opts?.nowMs?.() ?? Date.now())
      const inboundMessageId = typeof payload.inboundMessageId === 'string'
        ? payload.inboundMessageId
        : (typeof payload.messageId === 'string' ? payload.messageId : undefined)
      const inboundReplyTo = typeof payload.inboundReplyTo === 'string' ? payload.inboundReplyTo : undefined
      const inboundAuthorKind = payload.inboundAuthorKind === 'human' || payload.inboundAuthorKind === 'bot' || payload.inboundAuthorKind === 'agent'
        ? payload.inboundAuthorKind
        : undefined
      const inboundText = typeof payload.inboundText === 'string' ? payload.inboundText : text
      const payloadDrift = payload.driftWarning as OutboundDriftWarning | undefined
      const { antiPingPong, draftEchoMatch, draftMarkerDetected, driftWarning } = evaluatePackOutboundSafety({
        payloadDb: payload.db,
        payloadStore: payload.store,
        driftDb: opts?.driftDb,
        hostStore: opts?.store,
        owner,
        stream: intent.target,
        text,
        ...(inboundMessageId ? { inboundMessageId } : {}),
        ...(inboundReplyTo ? { inboundReplyTo } : {}),
        ...(inboundAuthorKind ? { inboundAuthorKind } : {}),
        inboundText,
        ...(situationId ? { situationId } : {}),
        ...(payloadDrift ? { payloadDriftWarning: payloadDrift } : {}),
        nowMs,
      })
      return {
        summary: `[${channelId}] ${op?.kind ?? intent.kind} -> ${intent.target}`,
        ...(text ? { diff: text } : {}),
        target: intent.target,
        ...(driftWarning ? { driftWarning } : {}),
        metadata: {
          hasConnector: Boolean(connector),
          ...(op?.kind === 'reply' && op.inThread ? { inThread: true } : {}),
          redLines,
          antiPingPong: {
            blocked: antiPingPong.blocked || draftEchoMatch || draftMarkerDetected,
            reason: draftEchoMatch ? 'outbound_echo' : draftMarkerDetected ? 'ai_avatar_marker' : antiPingPong.reason,
            markerDetected: antiPingPong.markerDetected || draftMarkerDetected,
            echoMatch: antiPingPong.echoMatch || draftEchoMatch,
            consecutiveBotTurns: antiPingPong.consecutiveBotTurns,
          },
        },
      }
    },
    redlineCheck(intent) {
      const targetRef = refSchema.safeParse(intent.target)
      const op = resolveOpFromIntent(intent)
      if (!targetRef.success || !op) {
        return { blocked: true, redLines: ['business_write'], reason: 'Invalid Feishu target ref or outbound operation' }
      }
      return { blocked: false, redLines: collectFeishuRedLines(intent.redLines, extractOpText(op)) }
    },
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

export interface CreateFeishuPackOptions {
  readSlots?: ReadSlots
  cliConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  larkxConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  connector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  feishuWriterConfig?: FeishuWriterConfig
  cliTransport?: FeishuCliTransport | FeishuWriteTransport | Pick<UserSessionConnector, 'write' | 'reconcile'>
  cliSourceConfig?: FeishuCliSourceConfig
  larkxTransport?: LarkxStreamTransport
  egressBroker?: EgressBroker
  vault?: SecretVault
  sessionTokenSecret?: string
  commandRunner?: SandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
  store?: PackHostStorePort
  driftDb?: unknown
  owner?: string
  nowMs?: () => number
}

function isConnectorLike(value: unknown): value is Pick<UserSessionConnector, 'write' | 'reconcile'> {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { write?: unknown }).write === 'function'
    && typeof (value as { reconcile?: unknown }).reconcile === 'function',
  )
}

function isFeishuWriteTransport(value: unknown): value is FeishuWriteTransport {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { send?: unknown }).send === 'function'
    && typeof (value as { reply?: unknown }).reply === 'function',
  )
}

function isFeishuCliTransport(value: unknown): value is FeishuCliTransport {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { status?: unknown }).status === 'function'
    && typeof (value as { exactHistory?: unknown }).exactHistory === 'function',
  )
}

function resolveFeishuConnectors(opts?: CreateFeishuPackOptions): {
  cliConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  larkxConnector?: Pick<UserSessionConnector, 'write' | 'reconcile'>
} {
  let writerConnector: Pick<UserSessionConnector, 'write' | 'reconcile'> | undefined
  if (opts?.feishuWriterConfig) {
    const transport = isFeishuWriteTransport(opts.cliTransport)
      ? opts.cliTransport
      : opts.feishuWriterConfig.transport
    writerConnector = new FeishuWriter({ ...opts.feishuWriterConfig, transport })
  }

  let transportConnector: Pick<UserSessionConnector, 'write' | 'reconcile'> | undefined
  if (opts?.cliTransport) {
    if (isConnectorLike(opts.cliTransport)) {
      transportConnector = opts.cliTransport
    } else if (isFeishuCliTransport(opts.cliTransport) && opts.cliSourceConfig) {
      transportConnector = new FeishuCliSource(opts.cliSourceConfig, opts.cliTransport)
    }
  } else if (opts?.cliSourceConfig?.writer) {
    transportConnector = opts.cliSourceConfig.writer
  }

  const fallback = opts?.connector ?? writerConnector ?? transportConnector
  return {
    cliConnector: opts?.cliConnector ?? transportConnector ?? fallback,
    larkxConnector: opts?.larkxConnector ?? writerConnector ?? fallback,
  }
}

export function createFeishuChannelWriters(opts?: CreateFeishuPackOptions): ChannelWriter[] {
  const resolved = resolveFeishuConnectors(opts)
  const writerOpts: FeishuChannelWriterOptions = {
    ...(opts?.store ? { store: opts.store } : {}),
    ...(opts?.driftDb ? { driftDb: opts.driftDb } : {}),
    ...(opts?.owner ? { owner: opts.owner } : {}),
    ...(opts?.nowMs ? { nowMs: opts.nowMs } : {}),
  }
  return [
    makeFeishuChannelWriter('feishu_cli', 'Feishu Official CLI', resolved.cliConnector, writerOpts),
    makeFeishuChannelWriter('feishu_larkx', 'Feishu Larkx', resolved.larkxConnector, writerOpts),
    makeFeishuChannelWriter('lark_cli_auto', 'Feishu CLI Auto', resolved.cliConnector, writerOpts),
    makeFeishuChannelWriter('larkx_manual', 'Feishu Manual', resolved.larkxConnector, writerOpts),
    makeFeishuChannelWriter('larkx_auto_risk', 'Feishu Auto Risk', resolved.larkxConnector, writerOpts),
  ]
}

export function createFeishuPack(opts?: CreateFeishuPackOptions): BuiltinScenarioPack {
  return {
    id: 'feishu',
    displayName: 'Feishu / Lark Collaboration Pack',
    version: '4.0.0',
    description: 'Wraps Feishu read/write/CLI connectors, replay fixture connector, domain exclusions, and allowlisted lark-cli read grammars under strict R3 human-approval outbound gates.',
    packAuthorizedDomains: FEISHU_PACK_AUTHORIZED_DOMAINS,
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
    recognizers: feishuRecognizers,
    cardHandlers: feishuCardHandlers,
    capabilities: [],
    connectors: [
      {
        id: 'feishu-read',
        displayName: 'Feishu Read Connector',
        kind: 'im',
        requireExplicitMount: true,
        create(createOpts) {
          const home = typeof createOpts.home === 'string' ? createOpts.home : join(homedir(), '.larkx')
          const account = typeof createOpts.account === 'string' && createOpts.account.trim()
            ? createOpts.account.trim()
            : 'default'
          const python = typeof createOpts.python === 'string' ? createOpts.python : 'python3'
          const tenant = typeof createOpts.tenant === 'string' && createOpts.tenant.trim() ? createOpts.tenant.trim() : 'local'
          return createStreamingFeishuConnector({
            tenant,
            account,
            home,
            python,
            ...(createOpts.region === 'feishu' || createOpts.region === 'lark' ? { region: createOpts.region } : {}),
            ...(typeof createOpts.userId === 'string' ? { userId: createOpts.userId } : {}),
            ...(Array.isArray(createOpts.roomIds) || createOpts.roomIds === 'all' ? { roomIds: createOpts.roomIds as 'all' | string[] } : {}),
            ...(createOpts.transport ? { transport: createOpts.transport as LarkxStreamTransport } : {}),
            ...(createOpts.lease ? { lease: createOpts.lease as FeedLease } : {}),
            ...(createOpts.fallbackCli ? { fallbackCli: createOpts.fallbackCli as UserSessionConnector } : {}),
          })
        },
      },
      {
        id: 'feishu-cli',
        displayName: 'Feishu Official CLI Connector',
        kind: 'im',
        requireExplicitMount: true,
        create(createOpts) {
          const tenant = typeof createOpts.tenant === 'string' && createOpts.tenant.trim() ? createOpts.tenant.trim() : 'local'
          const built = buildFeishuRuntimeConnectors({
            tenant,
            ...(typeof createOpts.profile === 'string' ? { profile: createOpts.profile } : {}),
            ...(typeof createOpts.appId === 'string' ? { appId: createOpts.appId } : {}),
            ...(typeof createOpts.openId === 'string' ? { openId: createOpts.openId } : {}),
            ...(createOpts.transport ? { transport: createOpts.transport as FeishuCliTransport } : {}),
            enabled: true,
          })
          return built['feishu-cli']!
        },
      },
      {
        id: 'feishu-replay',
        displayName: 'Feishu Replay Fixture Connector',
        kind: 'replay',
        create(createOpts) {
          const dir = String(createOpts.dir ?? '')
          if (!dir.trim()) throw new Error('Feishu replay requires a fixture directory')
          const clock = createOpts.clock as Clock
          return new ReplayConnector(dir, clock)
        },
      },
    ],
    tools: createFeishuPackTools({
      readSlots: opts?.readSlots,
      egressBroker: opts?.egressBroker,
      vault: opts?.vault,
      sessionTokenSecret: opts?.sessionTokenSecret,
      commandRunner: opts?.commandRunner,
      binaryResolver: opts?.binaryResolver,
    }),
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
        autonomy: 'observe',
        effort: 'medium',
        systemPrompt: 'Triage Feishu/Lark messages, draft clear replies behind OutboundGate, and never bypass human approval.',
        tools: ['feishu_read', 'feishu_describe_read_command', 'search_events', 'get_thread', 'create_draft'],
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
    uiLabels: {
      'pack.feishu.name': 'Feishu / Lark',
      'channel.lark_cli_auto': 'Feishu CLI Auto',
      'channel.larkx_manual': 'Feishu Manual',
      'channel.larkx_auto_risk': 'Feishu Auto Risk',
    },
    domainContractKeywords: ['feishu', 'lark', '飞书'],
    imAppPatterns: [/飞书|feishu|lark/iu],
    perceptionVocabulary: {
      conceptAliases: [{ conceptId: 'concept:token_rotation', terms: ['feishu_token'] }],
      identifierPatterns: [/\b(?:doxcn|doccn|obcn|wikcn|shtcn)[A-Za-z0-9]{8,32}\b/gu],
    },
    sensitiveAppNames: ['feishu', 'lark', '飞书'],
    sensitiveEnvPatterns: ['FEISHU_', 'LARK_'],
    cliProbes: [{ id: 'feishu', bin: 'lark-cli', args: ['--version'] }],
    bootstrapRuntime({ context }) {
      const unregCommands = registerFeishuReadCommands(context.commands)
      const unregCtx = registerFeishuMessageContextHook(context.sourceHooks)
      const unregDedupe = registerFeishuDedupeHook(context.sourceHooks)
      return () => {
        unregCommands()
        unregCtx()
        unregDedupe()
      }
    },
    createRuntimeConnectors(ctx) {
      return buildFeishuPackRuntimeConnectors(ctx, { readSlots: opts?.readSlots, larkxTransport: opts?.larkxTransport })
    },
  }
}

export const createPack = createFeishuPack
export const feishuPack: BuiltinScenarioPack = createFeishuPack()
