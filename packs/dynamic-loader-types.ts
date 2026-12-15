import type {
  Change,
  HookBus,
  HookRegistration,
  OutboundIntentRecord,
  PluginHostGrants,
  UnifiedToolPlane,
} from '../core/sdk/index.ts'
import type { McpClientHub, McpTransportFactory } from '../core/sdk/plugin-host.ts'
import { z } from 'zod'
import type { ScenarioPack, ScenarioPackRegistry } from './types.ts'

export const pluginKinds = [
  'connector',
  'capability',
  'recognizer',
  'memory',
  'tool',
  'pack',
] as const

export type PluginKind = (typeof pluginKinds)[number]

export const CURRENT_PLUGIN_ENGINE_VERSION = '4.0.0'

export const PLUGIN_PERMISSION_SCOPES = [
  'tools',
  'network',
  'fs',
  'memory',
  'outbound',
  'hooks:read',
  'hooks:write',
] as const

export type PluginPermissionScope = (typeof PLUGIN_PERMISSION_SCOPES)[number]

export const pluginManifestSchema = z.object({
  id: z.string().trim().min(1).regex(/^[a-zA-Z0-9._-]+$/u),
  name: z.string().trim().min(1),
  version: z.string().trim().min(1),
  kind: z.enum(pluginKinds),
  description: z.string().optional(),
  author: z.string().optional(),
  permissions: z.array(z.string().trim().min(1)).default([]),
  hooks: z.array(z.enum([
    'beforeToolCall',
    'afterToolCall',
    'onEventIngested',
    'onSessionCompleted',
    'beforeDraftSubmit',
  ])).optional(),
  entrypoint: z.string().optional(),
  engineVersion: z.string().trim().min(1).optional(),
  engines: z.object({
    mec: z.string().trim().min(1).optional(),
    supamec: z.string().trim().min(1).optional(),
  }).strict().optional(),
  integrity: z.string().trim().min(1).optional(),
  signature: z.string().trim().min(1).optional(),
  publicKeyId: z.string().trim().min(1).optional(),
  trust: z.enum(['trusted', 'untrusted']).optional(),
  enabled: z.boolean().optional(),
  mcp: z.object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    sandbox: z.enum(['seatbelt', 'srt']).optional(),
  }).strict().optional(),
}).strict()

export const dynamicPackManifestSchema = pluginManifestSchema
export type PluginManifest = z.infer<typeof pluginManifestSchema>
export type DynamicPackManifest = PluginManifest

export interface BeforeToolCallHookContext {
  toolName: string
  args: Record<string, unknown>
  owner?: string
  sessionId?: string
  runId?: string
}

export interface BeforeToolCallHookResult {
  block?: boolean
  reason?: string
  args?: Record<string, unknown>
}

export interface AfterToolCallHookContext {
  toolName: string
  args: Record<string, unknown>
  result?: unknown
  error?: string
  durationMs?: number
  owner?: string
  sessionId?: string
  runId?: string
}

export interface EventIngestedHookContext {
  source: string
  stream: string
  change: Change
  receivedAt: number
}

export interface SessionCompletedHookContext {
  runId: string
  sessionId: string
  runtimeId: string
  role: string
  state: string
  summary?: string | null
  exitCode?: number | null
}

export interface BeforeDraftSubmitHookContext {
  owner: string
  target: string
  targetKind: string
  text: string
  sourceRef: string
  actionKind?: string
  intent?: OutboundIntentRecord
}

export interface BeforeDraftSubmitHookResult {
  block?: boolean
  reason?: string
  text?: string
  metadata?: Record<string, unknown>
}

export interface PluginHooks {
  beforeToolCall?: (ctx: BeforeToolCallHookContext) => Promise<BeforeToolCallHookResult | void> | BeforeToolCallHookResult | void
  afterToolCall?: (ctx: AfterToolCallHookContext) => Promise<void> | void
  onEventIngested?: (ctx: EventIngestedHookContext) => Promise<void> | void
  onSessionCompleted?: (ctx: SessionCompletedHookContext) => Promise<void> | void
  beforeDraftSubmit?: (ctx: BeforeDraftSubmitHookContext) => Promise<BeforeDraftSubmitHookResult | void> | BeforeDraftSubmitHookResult | void
}

export type PackHooks = PluginHooks

export interface PluginApiContext {
  readonly manifest: PluginManifest
  registerHook<H extends HookRegistration>(hook: H): void
  registerPack(pack: ScenarioPack): void
  registerHooks(hooks: PluginHooks): void
}

export interface PluginStatusEntry {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly kind: PluginKind
  readonly enabled: boolean
  readonly loaded: boolean
  readonly trust: 'trusted' | 'untrusted'
  readonly permissions: readonly string[]
  readonly sourceDir: string
  readonly mcpServerId?: string
  readonly error?: string
}

export type DynamicPackStatusEntry = PluginStatusEntry

export type TrustedPluginPublicKeys = readonly string[] | Readonly<Record<string, string>>

export interface DynamicPackLoaderOptions {
  pluginGrants?: PluginHostGrants
  pluginsDir?: string
  hostVersion?: string
  disabledIds?: readonly string[]
  trustedPluginIds?: readonly string[]
  trustedPublicKeys?: TrustedPluginPublicKeys
  hookBus?: HookBus
  packRegistry?: ScenarioPackRegistry
  mcpClientHub?: McpClientHub
  toolPlane?: UnifiedToolPlane
  requireIntegrity?: boolean
  mcpTransportFactory?: McpTransportFactory
}

export type DynamicPluginLoaderOptions = DynamicPackLoaderOptions

export interface LoadedPackRecord {
  effectivePermissions?: readonly PluginPermissionScope[]
  manifest: PluginManifest
  sourceDir: string
  trust: 'trusted' | 'untrusted'
  enabled: boolean
  loaded: boolean
  mcpServerId?: string
  error?: string
  cleanupFns: Array<() => Promise<void> | void>
}

export function registerLegacyHooksOnBus(
  hookBus: HookBus,
  packId: string,
  hooks: PluginHooks,
  cleanupFns: Array<() => Promise<void> | void>,
): void {
  if (hooks.beforeToolCall) {
    const fn = hooks.beforeToolCall
    cleanupFns.push(hookBus.register({
      id: `${packId}:beforeToolCall`,
      event: 'beforeToolCall',
      kind: 'in_process',
      failMode: 'closed',
      handler: async (payload) => {
        const res = await fn({
          toolName: payload.toolName,
          args: payload.args,
          owner: payload.owner,
          sessionId: payload.sessionId,
          runId: payload.runId,
        })
        if (!res) return undefined
        return {
          ...(res.block !== undefined ? { block: res.block } : {}),
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
          ...(res.args !== undefined ? { args: res.args } : {}),
        }
      },
    }))
  }
  if (hooks.afterToolCall) {
    const fn = hooks.afterToolCall
    cleanupFns.push(hookBus.register({
      id: `${packId}:afterToolCall`,
      event: 'afterToolCall',
      kind: 'in_process',
      handler: async (payload) => {
        await fn({
          toolName: payload.toolName,
          args: payload.args,
          result: payload.result,
          error: payload.error,
          durationMs: payload.durationMs,
          owner: payload.owner,
          sessionId: payload.sessionId,
          runId: payload.runId,
        })
      },
    }))
  }
  if (hooks.onEventIngested) {
    const fn = hooks.onEventIngested
    cleanupFns.push(hookBus.register({
      id: `${packId}:onEventIngested`,
      event: 'onEventIngested',
      kind: 'in_process',
      handler: async (payload) => {
        await fn({
          source: payload.source,
          stream: payload.stream,
          change: payload.change,
          receivedAt: payload.receivedAt,
        })
      },
    }))
  }
  if (hooks.onSessionCompleted) {
    const fn = hooks.onSessionCompleted
    cleanupFns.push(hookBus.register({
      id: `${packId}:onSessionEnd`,
      event: 'onSessionEnd',
      kind: 'in_process',
      handler: async (payload) => {
        await fn({
          runId: payload.runId,
          sessionId: payload.sessionId,
          runtimeId: payload.runtimeId,
          role: payload.role,
          state: payload.state,
          summary: payload.summary,
          exitCode: payload.exitCode,
        })
      },
    }))
    cleanupFns.push(hookBus.register({
      id: `${packId}:onSubagentStop`,
      event: 'onSubagentStop',
      kind: 'in_process',
      handler: async (payload) => {
        await fn({
          runId: payload.runId,
          sessionId: payload.sessionId,
          runtimeId: payload.runtimeId,
          role: payload.role,
          state: payload.state,
          summary: payload.summary,
          exitCode: payload.exitCode,
        })
      },
    }))
  }
  if (hooks.beforeDraftSubmit) {
    const fn = hooks.beforeDraftSubmit
    cleanupFns.push(hookBus.register({
      id: `${packId}:beforeOutboundSubmit`,
      event: 'beforeOutboundSubmit',
      kind: 'in_process',
      failMode: 'closed',
      handler: async (payload) => {
        const res = await fn({
          owner: payload.owner,
          target: payload.target,
          targetKind: payload.targetKind,
          text: payload.text,
          sourceRef: payload.sourceRef,
          actionKind: payload.actionKind,
          intent: payload.intent as OutboundIntentRecord | undefined,
        })
        if (!res) return undefined
        return {
          ...(res.block !== undefined ? { block: res.block } : {}),
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
          ...(res.text !== undefined ? { text: res.text } : {}),
          ...(res.metadata !== undefined ? { metadata: res.metadata } : {}),
        }
      },
    }))
  }
}
