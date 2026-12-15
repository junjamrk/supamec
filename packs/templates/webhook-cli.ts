import { z } from 'zod'
import {
  defaultSandboxCommandRunner,
  type EgressBroker,
  type McpShapeTool,
  runSandboxedCommand,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../../core/sdk/index.ts'
import type {
  LoopLedgerPort,
  LoopUpsertInput,
  PackKVStore,
  ScenarioPack,
  ScenarioPackCategory,
  ScenarioPackChannel,
} from '../types.ts'

export type WebhookValidationResult =
  | { ok: true; eventId?: string; eventType?: string; data: unknown }
  | { ok: false; reason: string }

export interface WebhookAndCliPackOptions {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly description?: string
  readonly cliAllowlist: readonly string[]
  readonly webhookValidator: (
    payload: unknown,
    headers?: Readonly<Record<string, string | string[] | undefined>>,
  ) => WebhookValidationResult
  readonly mapEventToLoop?: (
    event: { eventType?: string; eventId?: string; data: unknown },
    owner: string,
  ) => LoopUpsertInput | null
  readonly tools?: readonly McpShapeTool[]
  readonly channels?: readonly ScenarioPackChannel[]
  readonly categories?: readonly ScenarioPackCategory[]
  readonly uiLabels?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly readOnly?: boolean
  readonly packAuthorizedDomains?: readonly string[]
  readonly egressBroker?: EgressBroker
  readonly egressSessionToken?: string
  readonly commandRunner?: SandboxCommandRunner
  readonly binaryResolver?: SandboxBinaryResolver
  readonly homeDir?: string
}

export interface WebhookAndCliRunOptions {
  cwd?: string
  timeoutMs?: number
  readOnly?: boolean
  allowedDomains?: readonly string[]
  egressBroker?: EgressBroker
  egressSessionToken?: string
  loopbackProxyPort?: number
  udsProxySocketPath?: string
  caCertPath?: string
  commandRunner?: SandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
  homeDir?: string
}

export interface WebhookAndCliPack extends ScenarioPack {
  runAllowlistedCli(
    command: string,
    args: readonly string[],
    opts?: WebhookAndCliRunOptions,
  ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>
  handleWebhookEvent(
    payload: unknown,
    opts: {
      owner: string
      headers?: Readonly<Record<string, string | string[] | undefined>>
      packKv?: PackKVStore
      loopLedger?: LoopLedgerPort
      nowMs?: number
    },
  ): {
    accepted: boolean
    reason?: string
    eventId?: string
    eventType?: string
    loop?: { loopId: string; status: string } | null
  }
}

export function createWebhookAndCliPack(options: WebhookAndCliPackOptions): WebhookAndCliPack {
  const packId = options.id.trim()
  if (!packId) throw new Error('WebhookAndCliPack id must be non-empty')
  const allowedCommands = new Set(options.cliAllowlist.map(c => c.trim()).filter(Boolean))
  const timeoutMs = Math.max(100, options.timeoutMs ?? 15_000)

  const runAllowlistedCli: WebhookAndCliPack['runAllowlistedCli'] = async (command, args, opts = {}) => {
    const cmd = command.trim()
    if (!cmd || !allowedCommands.has(cmd)) {
      throw new Error(`Command '${command}' is not in cliAllowlist for pack '${packId}'`)
    }
    if (/[\s;|&$`><\n\r]/u.test(cmd)) {
      throw new Error(`Unsafe CLI command rejected: '${command}'`)
    }
    const effectiveTimeout = opts.timeoutMs ?? timeoutMs
    const broker = opts.egressBroker ?? options.egressBroker
    const allowedDomains = opts.allowedDomains ?? options.packAuthorizedDomains
    let token = opts.egressSessionToken ?? options.egressSessionToken
    if (!token && broker) {
      try {
        token = broker.mintSessionToken({
          toolName: `pack:${packId}`,
          ...(allowedDomains ? { allowedDomains } : {}),
          ttlMs: Math.max(30_000, effectiveTimeout + 15_000),
        })
      } catch {
        // Broker has no sessionTokenSecret configured; proceed without token if unauthenticated broker
      }
    }
    const baseRunner = opts.commandRunner ?? options.commandRunner ?? defaultSandboxCommandRunner
    const wrappedRunner: SandboxCommandRunner = async (bin, argv, runOpts) => {
      const childEnv = { ...runOpts.env }
      if (token) {
        childEnv.MEC_EGRESS_TOKEN = token
      }
      return baseRunner(bin, argv, { ...runOpts, env: childEnv })
    }
    const res = await runSandboxedCommand({
      cwd: opts.cwd ?? process.cwd(),
      command: cmd,
      args: [...args],
      homeDir: opts.homeDir ?? options.homeDir,
      readOnly: opts.readOnly ?? options.readOnly ?? true,
      allowNetwork: false,
      loopbackProxyPort: opts.loopbackProxyPort ?? broker?.loopbackPort ?? undefined,
      udsProxySocketPath: opts.udsProxySocketPath ?? broker?.socketPath,
      caCertPath: opts.caCertPath ?? broker?.caCertPath ?? undefined,
      egressSessionToken: token,
      ...(token ? { envAllowlist: { MEC_SESSION_TOKEN: token } } : {}),
      runtimeId: `pack_${packId}`,
      timeoutMs: effectiveTimeout,
      binaryResolver: opts.binaryResolver ?? options.binaryResolver,
      commandRunner: wrappedRunner,
    })
    return {
      ok: res.ok,
      exitCode: res.exitCode ?? 1,
      stdout: res.stdout,
      stderr: res.stderr,
    }
  }

  const handleWebhookEvent: WebhookAndCliPack['handleWebhookEvent'] = (payload, opts) => {
    const verified = options.webhookValidator(payload, opts.headers)
    if (!verified.ok) {
      return { accepted: false, reason: verified.reason }
    }
    const nowMs = opts.nowMs ?? Date.now()
    const eventId = verified.eventId ?? `evt_${nowMs}`
    if (opts.packKv) {
      opts.packKv.set(
        opts.owner,
        packId,
        `webhook:${eventId}`,
        { eventType: verified.eventType ?? 'webhook', data: verified.data, receivedAt: nowMs },
        nowMs,
      )
    }
    let loop: { loopId: string; status: string } | null = null
    if (options.mapEventToLoop && opts.loopLedger) {
      const mapped = options.mapEventToLoop(
        { eventId, eventType: verified.eventType, data: verified.data },
        opts.owner,
      )
      if (mapped) {
        loop = opts.loopLedger.upsertLoop(mapped)
      }
    }
    return {
      accepted: true,
      eventId,
      eventType: verified.eventType,
      loop,
    }
  }

  const cliTool: McpShapeTool = {
    name: `${packId}_cli`,
    description: `Run an allowlisted CLI command for pack ${options.name} without shell interpolation.`,
    readOnly: false,
    inputSchema: z.object({
      command: z.string().trim().min(1),
      args: z.array(z.string()).default([]),
      cwd: z.string().trim().min(1).optional(),
    }),
    async execute(raw) {
      const parsed = raw as { command: string; args?: string[]; cwd?: string }
      return runAllowlistedCli(parsed.command, parsed.args ?? [], { cwd: parsed.cwd })
    },
  }

  return {
    id: packId,
    displayName: options.name,
    version: options.version ?? '1.0.0',
    description: options.description,
    ...(options.packAuthorizedDomains ? { packAuthorizedDomains: options.packAuthorizedDomains } : {}),
    channels: options.channels ?? [],
    categories: options.categories ?? [],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: [...(options.tools ?? []), ...(allowedCommands.size > 0 ? [cliTool] : [])],
    uiLabels: options.uiLabels ?? {},
    runAllowlistedCli,
    handleWebhookEvent,
  }
}
