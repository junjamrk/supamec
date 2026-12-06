import type { McpShapeTool } from '../core/chief/tools.ts'
import type { Recognizer } from '../core/derive/recognizers/types.ts'
import type { Category, ExtensibleSendChannel } from '../core/domain.ts'
import type { OutboundStore } from '../core/outbound/intents.ts'
import type { PluginManifest } from '../core/plugins/sdk.ts'
import type { SourceRegistration } from '../core/adapters/personal-source.ts'
import type { Capability, Clock, UserSessionConnector } from '../core/ports.ts'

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

export interface ScenarioPack {
  readonly id: string
  readonly displayName: string
  readonly version: string
  readonly description?: string
  readonly channels: readonly ScenarioPackChannel[]
  readonly categories: readonly ScenarioPackCategory[]
  readonly commands: readonly ScenarioPackCommand[]
  readonly recognizers: readonly Recognizer[]
  readonly capabilities: readonly ScenarioPackCapabilityEntry[]
  readonly connectors: readonly ScenarioPackConnectorEntry[]
  readonly tools: readonly McpShapeTool[]
  readonly uiLabels: Readonly<Record<string, string>>
}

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
}
