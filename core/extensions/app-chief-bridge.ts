import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpShapeTool } from '../chief/tools.ts'
import type {
  AppActionManifest,
  ChiefMcpToolSpec,
  InboxEnqueueInput,
  InboxPort,
} from '../contracts/plan-to-nine.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import type { AppActionGate } from './app-action-gate.ts'
import type { AppInboxEmission } from './app-process-host.ts'
import type { AppHostStorage } from './app-storage.ts'
import { jsonSchemaToZod } from '../mcp/client-hub/security-and-schema.ts'
import { classifyAction } from './app-action-policy.ts'
import { canonicalAppToolName } from './directory-app-manifest.ts'

interface OwnerToolDispatchEntry {
  readonly owner: string
  readonly appId: string
  readonly readOnly: boolean
  readonly category: 'read' | 'local_write' | 'external_write'
  readonly defaultPolicy: 'always_allow' | 'require_approval'
  readonly execute: (rawInput: unknown, ctx: { readonly owner?: string; readonly runId?: string }) => Promise<unknown>
}

interface MultiOwnerToolPlaneHost {
  __appOwnerToolDispatches?: Map<string, Map<string, OwnerToolDispatchEntry>>
}

function ownerDispatchRegistry(toolPlane: UnifiedToolPlane): Map<string, Map<string, OwnerToolDispatchEntry>> {
  const host = toolPlane as unknown as MultiOwnerToolPlaneHost
  return host.__appOwnerToolDispatches ?? (host.__appOwnerToolDispatches = new Map())
}

function ownerTagSegment(owner: string): string {
  return createHash('sha256').update(owner).digest('hex').slice(0, 12)
}

/** The arguments the app declared, so the chief knows what to pass. A schema nobody can read leaves them open. */
function argumentSchema(action: AppActionManifest): z.ZodType {
  try { return jsonSchemaToZod(action.inputJsonSchema) } catch { return z.record(z.unknown()) }
}

export interface AppChiefInboxRecord {
  readonly eventId: string
  readonly owner: string
  readonly appId: string
  readonly eventName: string
  readonly summary: string
  readonly status?: string
  readonly ref?: string
  readonly stateDelta?: Readonly<Record<string, unknown>>
  readonly receivedAtMs: number
  readonly inboxId?: string
}

export interface AppChiefBridgeDeps {
  readonly owner: string
  readonly storage: AppHostStorage
  readonly actionGate: AppActionGate
  readonly toolPlane?: UnifiedToolPlane
  readonly inboxPort?: InboxPort
  readonly perceptionBridge?: PerceptionBridge
  /** An event the app declared as an alert, once per occurrence. */
  readonly onAlert?: (emission: AppInboxEmission) => void
  readonly onError?: (context: string, error: unknown) => void
  readonly nowMs?: () => number
}

/**
 * Bidirectional Chief <-> App integration (H6):
 * 1. App -> Chief: app worker `emitChange()` writes structured `app_event` entries into the
 *    Unified Inbox (`B1`) with an isolated untrusted `TrustDomain`, plus optional PerceptionBridge fan-out.
 * 2. Chief -> App: every enabled installed app's `exposeToChief: true` actions dynamically register on
 *    `UnifiedToolPlane` as `app_<appId>_<actionId>` (and export `ChiefMcpToolSpec` descriptors), routing
 *    directly through `AppActionGate` -> `OutboundGate`!
 */
interface BuilderToolPlaneHost {
  __appBuilderToolDispatches?: Map<string, Map<string, (input: unknown) => Promise<unknown> | unknown>>
}

function builderDispatchRegistry(
  toolPlane: UnifiedToolPlane,
): Map<string, Map<string, (input: unknown) => Promise<unknown> | unknown>> {
  const host = toolPlane as unknown as BuilderToolPlaneHost
  return host.__appBuilderToolDispatches ?? (host.__appBuilderToolDispatches = new Map())
}

/** Registers owner-scoped Chief App-Builder tools (`create_app`, `modify_app`, `preview_app`) on a shared UnifiedToolPlane (#8). */
export function registerMultiOwnerBuilderTools(
  toolPlane: UnifiedToolPlane,
  owner: string,
  tools: readonly McpShapeTool[],
): void {
  const registry = builderDispatchRegistry(toolPlane)
  for (const tool of tools) {
    let ownersMap = registry.get(tool.name)
    if (!ownersMap) {
      ownersMap = new Map()
      registry.set(tool.name, ownersMap)
    }
    ownersMap.set(owner, (rawInput) => tool.execute(rawInput, {} as never))
    toolPlane.register(
      {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: tool.readOnly,
        replay: tool.readOnly ? 'safe' : 'unsafe',
        source: 'core',
        category: tool.readOnly ? 'read' : 'local_write',
        defaultPolicy: tool.readOnly ? 'always_allow' : 'require_approval',
        sandboxRequirement: 'in_process_safe',
        execute: async (input, ctx) => {
          const callerOwner = ctx?.owner
          if (!callerOwner) {
            throw new Error(`Missing caller owner context for builder tool '${tool.name}'`)
          }
          const handler = registry.get(tool.name)?.get(callerOwner)
          if (!handler) {
            throw new Error(`Cross-owner builder tool '${tool.name}' denied: no runtime registered for owner '${callerOwner}'`)
          }
          return handler(input)
        },
      },
      { replace: true, sourceTag: 'core' },
    )
  }
}

export function unregisterMultiOwnerBuilderTools(toolPlane: UnifiedToolPlane, owner: string): void {
  const registry = builderDispatchRegistry(toolPlane)
  for (const [toolName, ownersMap] of [...registry.entries()]) {
    ownersMap.delete(owner)
    if (ownersMap.size === 0) {
      registry.delete(toolName)
      toolPlane.unregister(toolName)
    }
  }
}

export class AppChiefBridge {
  private readonly deps: AppChiefBridgeDeps
  private readonly inboxLog: AppChiefInboxRecord[] = []
  private readonly registeredAppTools = new Map<string, string[]>()

  constructor(deps: AppChiefBridgeDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  /** Receives an app worker state-change emission and writes it into the Unified Inbox (B1 / H6). */
  handleWorkerEmission(emission: AppInboxEmission): AppChiefInboxRecord {
    const eventId = randomUUID()
    const alert = this.deps.storage.getInstall(emission.owner, emission.appId)?.manifest.alerts?.some((a) => a.eventName === emission.eventName)
    const nowMs = emission.timestampMs || this.now()
    const inboxInput: InboxEnqueueInput = {
      owner: emission.owner,
      sourceId: `app:${emission.appId}`,
      externalId: emission.externalId ?? `${emission.appId}:${emission.eventName}:${eventId}`,
      revision: emission.revision ?? '1',
      trustDomain: {
        domainId: `app:${emission.appId}`,
        trusted: false,
        localOnly: false,
        sensitivity: 'normal',
        appId: emission.appId,
      },
      occurredAtMs: nowMs,
      receivedAtMs: nowMs,
      payload: {
        kind: 'app_event',
        appId: emission.appId,
        eventName: emission.eventName,
        summary: emission.summary,
        ...(emission.status ? { status: emission.status } : {}),
        ...(emission.ref ? { ref: emission.ref } : {}),
        ...(emission.stateDelta ? { stateDelta: emission.stateDelta } : {}),
        ...(alert ? { alert: true as const } : {}),
      },
    }

    let inboxId: string | undefined
    let deduplicated = false
    if (this.deps.inboxPort) {
      const enqueued = this.deps.inboxPort.enqueue(inboxInput)
      inboxId = enqueued.entry.inboxId
      deduplicated = enqueued.deduplicated
    }

    if (alert && !deduplicated) this.deps.onAlert?.(emission)

    // M8: Suppress duplicate PerceptionBridge fan-out when Unified Inbox already deduplicated this emission!
    if (this.deps.perceptionBridge && !deduplicated) {
      const scalarAttrs: Record<string, string | number | boolean> = {}
      if (emission.stateDelta) {
        for (const [k, v] of Object.entries(emission.stateDelta)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            scalarAttrs[k] = v
          }
        }
      }
      void this.deps.perceptionBridge
        .ingestInboundChange({
          kind: 'artifact',
          artifactKind: 'signal',
          state: emission.status === 'resolved' ? 'closed' : 'updated',
          artifactKey: emission.ref ?? `app:${emission.appId}:${emission.eventName}`,
          title: `[${emission.appId}] ${emission.eventName}`,
          summary: emission.summary,
          attributes: scalarAttrs,
          eventId,
          owner: emission.owner,
          timestampMs: nowMs,
          audienceScope: `system:app:${emission.appId}`,
          sensitivity: 'normal',
        })
        .catch((err) => {
          this.deps.onError?.(`perceptionFanOut:${emission.appId}:${emission.eventName}`, err)
        })
    }

    const record: AppChiefInboxRecord = {
      eventId,
      owner: emission.owner,
      appId: emission.appId,
      eventName: emission.eventName,
      summary: emission.summary,
      ...(emission.status ? { status: emission.status } : {}),
      ...(emission.ref ? { ref: emission.ref } : {}),
      ...(emission.stateDelta ? { stateDelta: emission.stateDelta } : {}),
      receivedAtMs: nowMs,
      ...(inboxId ? { inboxId } : {}),
    }
    this.inboxLog.unshift(record)
    if (this.inboxLog.length > 200) this.inboxLog.pop()
    return record
  }

  listRecentEmissions(appId?: string, limit = 50): readonly AppChiefInboxRecord[] {
    const filtered = appId ? this.inboxLog.filter((e) => e.appId === appId) : this.inboxLog
    return filtered.slice(0, Math.max(1, limit))
  }

  /** Dynamically registers/updates a single installed app's actions on UnifiedToolPlane with strict owner isolation. */
  syncAppTools(appId: string, toolPlane = this.deps.toolPlane): readonly string[] {
    if (!toolPlane) return []
    this.unregisterAppTools(appId, toolPlane)

    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install || !install.enabled) return []

    const dispatchMap = ownerDispatchRegistry(toolPlane)
    const names: string[] = []
    const seenToolNames = new Set<string>()
    const ownerTag = `pack:app_${ownerTagSegment(this.deps.owner)}_${appId}` as const

    for (const action of install.manifest.actions) {
      if (!action.exposeToChief) continue
      const toolName = canonicalAppToolName(install.appId, action.id)
      if (seenToolNames.has(toolName)) {
        throw new Error(`Colliding Chief tool name '${toolName}' in app '${install.appId}'`)
      }
      seenToolNames.add(toolName)

      const tier = classifyAction(install, action)
      const readOnly = action.kind === 'read'
      const category: 'read' | 'local_write' | 'external_write' = readOnly ? 'read' : action.kind === 'local_state' ? 'local_write' : 'external_write'
      // The action gate behind the tool asks the owner. Asking for the tool as well would be two questions about one thing.
      const defaultPolicy = 'always_allow' as const

      let ownersMap = dispatchMap.get(toolName)
      if (!ownersMap) {
        ownersMap = new Map()
        dispatchMap.set(toolName, ownersMap)
      }
      const existingForOwner = ownersMap.get(this.deps.owner)
      if (existingForOwner && existingForOwner.appId !== install.appId) {
        throw new Error(`Cross-app Chief tool collision on '${toolName}': already owned by '${existingForOwner.appId}', cannot register for '${install.appId}'`)
      }
      ownersMap.set(this.deps.owner, {
        owner: this.deps.owner,
        appId: install.appId,
        readOnly,
        category,
        defaultPolicy,
        execute: async (rawInput, ctx) => {
          if (ctx.owner && ctx.owner !== this.deps.owner) {
            throw new Error(`Cross-owner tool execution denied: tool belongs to '${this.deps.owner}', caller is '${ctx.owner}'`)
          }
          const args = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
          return this.deps.actionGate.invoke({
            owner: this.deps.owner,
            appId: install.appId,
            actionId: action.id,
            caller: 'chief',
            args,
          })
        },
      })

      const handlers = [...ownersMap.values()]
      const effectiveReadOnly = handlers.every((h) => h.readOnly)
      const effectivePolicy = handlers.some((h) => h.defaultPolicy === 'require_approval') ? 'require_approval' : 'always_allow'
      const effectiveCategory = handlers.some((h) => h.category === 'external_write')
        ? 'external_write'
        : handlers.some((h) => h.category === 'local_write')
          ? 'local_write'
          : 'read'

      toolPlane.register(
        {
          name: toolName,
          description: `[App: ${install.manifest.name}] ${action.title} — ${action.description}${
            tier.money ? ' (moves money: the owner confirms each one, within its limit)' : tier.paper ? ' (paper trading, no real money)' : ''
          }`,
          inputSchema: argumentSchema(action),
          readOnly: effectiveReadOnly,
          replay: effectiveReadOnly ? 'safe' : 'unsafe',
          source: ownerTag,
          category: effectiveCategory,
          defaultPolicy: effectivePolicy,
          sandboxRequirement: 'in_process_safe',
          execute: async (rawInput, ctx) => {
            const callerOwner = ctx.owner
            if (!callerOwner) {
              throw new Error(`Missing caller owner context for app tool '${toolName}'`)
            }
            const handler = dispatchMap.get(toolName)?.get(callerOwner)
            if (!handler) {
              throw new Error(`Cross-owner app tool execution denied: no '${toolName}' registered for owner '${callerOwner}'`)
            }
            return handler.execute(rawInput, ctx)
          },
        },
        { replace: true, sourceTag: ownerTag },
      )
      names.push(toolName)
    }
    this.registeredAppTools.set(appId, names)
    return names
  }

  unregisterAppTools(appId: string, toolPlane = this.deps.toolPlane): void {
    if (!toolPlane) return
    const dispatchMap = ownerDispatchRegistry(toolPlane)
    const prevNames = this.registeredAppTools.get(appId) ?? []
    for (const toolName of prevNames) {
      const ownersMap = dispatchMap.get(toolName)
      if (ownersMap) {
        if (ownersMap.get(this.deps.owner)?.appId === appId) {
          ownersMap.delete(this.deps.owner)
        }
        if (ownersMap.size === 0) {
          dispatchMap.delete(toolName)
          toolPlane.unregister(toolName)
        }
      }
    }
    this.registeredAppTools.delete(appId)
  }

  syncAllAppTools(toolPlane = this.deps.toolPlane): readonly string[] {
    if (!toolPlane) return []
    const all: string[] = []
    for (const install of this.deps.storage.listInstalls(this.deps.owner)) {
      all.push(...this.syncAppTools(install.appId, toolPlane))
    }
    return all
  }

  /** Exports `ChiefMcpToolSpec` descriptors for all enabled installed apps (`AppHostRpcContract.exportChiefActionTools`). */
  exportChiefActionTools(owner: string): readonly ChiefMcpToolSpec[] {
    if (owner !== this.deps.owner) {
      throw new Error(`Cross-owner exportChiefActionTools denied: bridge belongs to '${this.deps.owner}', got '${owner}'`)
    }
    const out: ChiefMcpToolSpec[] = []
    for (const install of this.deps.storage.listInstalls(owner)) {
      if (!install.enabled) continue
      for (const action of install.manifest.actions) {
        if (!action.exposeToChief) continue
        out.push({
          name: canonicalAppToolName(install.appId, action.id),
          category: 'app_action',
          description: `[App: ${install.manifest.name}] ${action.title} — ${action.description}`,
          readOnly: action.kind === 'read',
          appBinding: { appId: install.appId, actionId: action.id },
          inputJsonSchema: action.inputJsonSchema,
        })
      }
    }
    return out
  }
}
