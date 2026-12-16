import type { McpShapeTool } from '../core/chief/tools.ts'
import type { Recognizer } from '../core/derive/recognizers/types.ts'
import type { ActionIntent, Category, ExtensibleSendChannel } from '../core/domain.ts'
import type { AgentSpecSeed } from '../core/harness/agent-spec.ts'
import type { OutboundStore } from '../core/outbound/intents.ts'
import type { PluginManifest } from '../core/plugins/sdk.ts'
import type { SourceRegistration } from '../core/adapters/personal-source.ts'
import type { Capability, Clock, UserSessionConnector, WriteResult } from '../core/ports.ts'

export interface ScenarioPackChannel {
  readonly channelId: ExtensibleSendChannel
  readonly kind: string
  readonly displayName: string
  readonly requiresRedlineCheck: boolean
}

export interface ScenarioPackCategory {
  readonly id: Category
  readonly label: string
  readonly description?: string
}

export interface ScenarioPackCommand {
  readonly id: string
  readonly description: string
  readonly readOnly: boolean
  readonly operation?: string
}

export interface ScenarioPackCapabilityEntry {
  readonly id: string
  readonly entityTypes: readonly string[]
  readonly source?: SourceRegistration
  readonly create?: (clock: Clock, opts?: Record<string, unknown>) => Capability
}

export interface ScenarioPackConnectorEntry {
  readonly id: string
  readonly displayName: string
  readonly kind: 'im' | 'replay' | 'forge' | 'research' | (string & {})
  readonly create?: (opts: Record<string, unknown>) => UserSessionConnector
}

export interface ChannelWriter {
  readonly channelId: ExtensibleSendChannel
  readonly displayName?: string
  write(intent: ActionIntent, grant?: string): Promise<WriteResult>
  reconcile?(idempotencyKey: string): Promise<WriteResult>
}

export interface PackRoutineSeed {
  readonly routineId?: string
  readonly kind: 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'
  readonly title: string
  readonly scheduleExpr?: string | null
  readonly match?: Record<string, unknown> | null
  readonly agentSpecId?: string | null
  readonly enabled?: boolean
}

export interface PackPolicyDefaults {
  readonly isolatedDomainExclusions?: readonly string[]
  readonly allowedActionProtocols?: readonly string[]
  readonly modelPresets?: Readonly<Record<string, unknown>>
}

export interface PackUiPanel {
  readonly id: string
  readonly title: string
  readonly route?: string
  readonly icon?: string
  readonly order?: number
}

export interface ScenarioPack {
  readonly id: string
  readonly displayName: string
  readonly version: string
  readonly description?: string
  readonly channels: readonly ScenarioPackChannel[]
  readonly channelWriters?: readonly ChannelWriter[]
  readonly categories: readonly ScenarioPackCategory[]
  readonly commands: readonly ScenarioPackCommand[]
  readonly recognizers: readonly Recognizer[]
  readonly capabilities: readonly ScenarioPackCapabilityEntry[]
  readonly connectors: readonly ScenarioPackConnectorEntry[]
  readonly tools: readonly McpShapeTool[]
  readonly agentPresets?: readonly AgentSpecSeed[]
  readonly routines?: readonly PackRoutineSeed[]
  readonly policyDefaults?: PackPolicyDefaults
  readonly uiPanels?: readonly PackUiPanel[]
  readonly uiLabels: Readonly<Record<string, string>>
}

export type ExtensionPack = ScenarioPack

export class ScenarioPackRegistry {
  private readonly packs = new Map<string, ScenarioPack>()

  register(pack: ScenarioPack): ScenarioPack {
    if (!pack.id.trim()) {
      throw new Error('ScenarioPack id must be non-empty')
    }
    if (this.packs.has(pack.id)) {
      throw new Error(`Duplicate ScenarioPack id: ${pack.id}`)
    }
    this.packs.set(pack.id, pack)
    return pack
  }

  get(id: string): ScenarioPack | undefined {
    return this.packs.get(id)
  }

  list(): ScenarioPack[] {
    return [...this.packs.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  allChannels(): Array<ScenarioPackChannel & { packId: string }> {
    const out: Array<ScenarioPackChannel & { packId: string }> = []
    for (const pack of this.list()) {
      for (const ch of pack.channels) {
        out.push({ ...ch, packId: pack.id })
      }
    }
    return out
  }

  allCategories(): ScenarioPackCategory[] {
    const seen = new Map<string, ScenarioPackCategory>()
    for (const pack of this.list()) {
      for (const cat of pack.categories) {
        if (!seen.has(cat.id)) seen.set(cat.id, cat)
      }
    }
    return [...seen.values()]
  }

  allRecognizers(): Recognizer[] {
    const seen = new Map<string, Recognizer>()
    for (const pack of this.list()) {
      for (const rec of pack.recognizers) {
        if (!seen.has(rec.id)) seen.set(rec.id, rec)
      }
    }
    return [...seen.values()]
  }

  allTools(): McpShapeTool[] {
    const seen = new Map<string, McpShapeTool>()
    for (const pack of this.list()) {
      for (const tool of pack.tools) {
        if (!seen.has(tool.name)) seen.set(tool.name, tool)
      }
    }
    return [...seen.values()]
  }

  mergedUiLabels(): Record<string, string> {
    const labels: Record<string, string> = {}
    for (const pack of this.list()) {
      Object.assign(labels, pack.uiLabels)
    }
    return labels
  }

  syncChannelsToOutboundStore(store: OutboundStore): void {
    for (const ch of this.allChannels()) {
      store.registerChannel({
        channelId: ch.channelId,
        packId: ch.packId,
        kind: ch.kind,
        displayName: ch.displayName,
        requiresRedlineCheck: ch.requiresRedlineCheck,
      })
    }
  }

  toPluginManifests(): PluginManifest[] {
    return this.list().map(pack => ({
      id: `pack.${pack.id}`,
      name: pack.displayName,
      version: pack.version,
      kind: 'pack' as const,
      description: pack.description,
      permissions: [],
    }))
  }

  allChannelWriters(): Array<ChannelWriter & { packId: string }> {
    const out: Array<ChannelWriter & { packId: string }> = []
    for (const pack of this.list()) {
      for (const writer of pack.channelWriters ?? []) {
        out.push({ ...writer, packId: pack.id })
      }
    }
    return out
  }

  allAgentPresets(): AgentSpecSeed[] {
    const out: AgentSpecSeed[] = []
    for (const pack of this.list()) {
      for (const preset of pack.agentPresets ?? []) {
        out.push(preset)
      }
    }
    return out
  }

  allRoutines(): Array<PackRoutineSeed & { packId: string }> {
    const out: Array<PackRoutineSeed & { packId: string }> = []
    for (const pack of this.list()) {
      for (const r of pack.routines ?? []) {
        out.push({ ...r, packId: pack.id })
      }
    }
    return out
  }

  mergedPolicyDefaults(): {
    isolatedDomainExclusions: string[]
    allowedActionProtocols: string[]
    modelPresets: Record<string, unknown>
  } {
    const domains = new Set<string>()
    const protocols = new Set<string>(['https:', 'http:'])
    const modelPresets: Record<string, unknown> = {}
    for (const pack of this.list()) {
      for (const d of pack.policyDefaults?.isolatedDomainExclusions ?? []) domains.add(d)
      for (const p of pack.policyDefaults?.allowedActionProtocols ?? []) protocols.add(p)
      if (pack.policyDefaults?.modelPresets) {
        Object.assign(modelPresets, pack.policyDefaults.modelPresets)
      }
    }
    return {
      isolatedDomainExclusions: [...domains],
      allowedActionProtocols: [...protocols],
      modelPresets,
    }
  }

  allUiPanels(): Array<PackUiPanel & { packId: string }> {
    const out: Array<PackUiPanel & { packId: string }> = []
    for (const pack of this.list()) {
      for (const panel of pack.uiPanels ?? []) {
        out.push({ ...panel, packId: pack.id })
      }
    }
    return out.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))
  }
}

export const ExtensionPackRegistry = ScenarioPackRegistry
