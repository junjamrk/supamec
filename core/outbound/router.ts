import type { ChannelWriter, ExtensionPack } from '../../packs/types.ts'
import type { ActionIntent, ExtensibleSendChannel, Op, Ref, SendMode } from '../domain.ts'
import { writeResultSchema, type WriteResult } from '../ports.ts'
import { extractOpText, type OutboundIntentRecord } from './intents.ts'

export type OutboundConnectorLike = {
  write(target: Ref, op: Op, idempotencyKey: string, grant: string): Promise<WriteResult>
  reconcile(idempotencyKey: string): Promise<WriteResult>
}

export interface ChannelTransportConfig {
  channelId: ExtensibleSendChannel
  kind?: string
  requiresHumanApproval?: boolean
  appendAiCloneSuffix?: boolean
  minJitterMs?: number
  isRiskChannel?: boolean
  isEchoChannel?: boolean
  banRiskWarning?: string
  buildTransportArgs?: (input: {
    target: string
    text: string
    idempotencyKey: string
    replyMessageId?: string
  }) => string[]
}

export interface ChannelPolicyDefaults {
  manualChannel: ExtensibleSendChannel
  autoChannel: ExtensibleSendChannel
  riskAutoChannel?: ExtensibleSendChannel
  riskMinJitterMs?: number
  riskWarning?: string
}

/**
 * Channel-agnostic outbound router dispatching approved intents by `channel`
 * to Pack-registered `ChannelWriter`s (`packs/types.ts`).
 */
export class OutboundChannelRouter {
  private readonly writers = new Map<string, ChannelWriter>()
  private readonly configs = new Map<string, ChannelTransportConfig>()
  private defaults: ChannelPolicyDefaults = {
    manualChannel: 'manual',
    autoChannel: 'auto',
    riskAutoChannel: 'auto_risk',
    riskMinJitterMs: 3_000,
  }

  setDefaults(defaults: Partial<ChannelPolicyDefaults>): void {
    this.defaults = { ...this.defaults, ...defaults }
  }

  getDefaults(): ChannelPolicyDefaults {
    return { ...this.defaults }
  }

  registerWriter(writer: ChannelWriter, config?: Omit<ChannelTransportConfig, 'channelId'>): void {
    const id = writer.channelId.trim()
    if (!id) throw new Error('ChannelWriter channelId must be non-empty')
    this.writers.set(id, writer)
    if (config) {
      this.configs.set(id, { ...config, channelId: id })
    } else if (!this.configs.has(id)) {
      this.configs.set(id, { channelId: id })
    }
  }

  unregisterWriter(channelId: ExtensibleSendChannel): boolean {
    return this.writers.delete(channelId)
  }

  registerChannelConfig(config: ChannelTransportConfig): void {
    const id = config.channelId.trim()
    if (!id) throw new Error('ChannelTransportConfig channelId must be non-empty')
    this.configs.set(id, { ...config, channelId: id })
  }

  getChannelConfig(channelId: ExtensibleSendChannel): ChannelTransportConfig | undefined {
    return this.configs.get(channelId)
  }

  registerPack(pack: ExtensionPack): void {
    for (const ch of pack.channels) {
      this.registerChannelConfig({
        channelId: ch.channelId,
        kind: ch.kind,
        requiresHumanApproval: ch.requiresRedlineCheck,
      })
    }
    for (const writer of pack.channelWriters ?? []) {
      this.registerWriter(writer)
    }
  }

  syncFromRegistry(registry: { list(): readonly ExtensionPack[] }): void {
    for (const pack of registry.list()) {
      this.registerPack(pack)
    }
  }

  hasWriter(channelId: ExtensibleSendChannel): boolean {
    return this.writers.has(channelId)
  }

  getWriter(channelId: ExtensibleSendChannel): ChannelWriter | undefined {
    return this.writers.get(channelId)
  }

  listChannels(): ExtensibleSendChannel[] {
    return [...new Set([...this.configs.keys(), ...this.writers.keys()])].sort()
  }

  isEchoTrackedChannel(channelId: ExtensibleSendChannel): boolean {
    const cfg = this.configs.get(channelId)
    if (cfg?.isEchoChannel !== undefined) return cfg.isEchoChannel
    return cfg?.kind === 'im' || this.writers.has(channelId)
  }

  resolveChannelForMode(opts: {
    requestedChannel?: ExtensibleSendChannel
    effectiveSendMode: SendMode
    allowRiskAutoSend?: boolean
  }): {
    channel: ExtensibleSendChannel
    config?: ChannelTransportConfig
  } {
    if (opts.requestedChannel) {
      return {
        channel: opts.requestedChannel,
        config: this.configs.get(opts.requestedChannel),
      }
    }
    if (opts.effectiveSendMode === 'auto-silent' || opts.effectiveSendMode === 'auto-60s') {
      if (opts.allowRiskAutoSend && this.defaults.riskAutoChannel) {
        return {
          channel: this.defaults.riskAutoChannel,
          config: this.configs.get(this.defaults.riskAutoChannel),
        }
      }
      return {
        channel: this.defaults.autoChannel,
        config: this.configs.get(this.defaults.autoChannel),
      }
    }
    return {
      channel: this.defaults.manualChannel,
      config: this.configs.get(this.defaults.manualChannel),
    }
  }

  toActionIntent(intent: OutboundIntentRecord, opOverride?: Op): ActionIntent {
    const op = opOverride ?? intent.op
    const base = intent.actionIntent
    const channel = intent.sendChannel ?? base?.channel ?? this.defaults.manualChannel
    const text = extractOpText(op)
    return {
      channel,
      kind: base?.kind ?? op.kind,
      target: base?.target ?? intent.target,
      payload: {
        ...(base?.payload ?? {}),
        op,
        ...(text ? { text } : {}),
        targetKind: intent.targetKind,
        project: intent.project,
        sourceRef: intent.sourceRef,
      },
      redLines: base?.redLines ?? intent.redLines.map(r => r.code),
      idempotencyKey: intent.idempotencyKey,
      ...(base?.reversibility ? { reversibility: base.reversibility } : {}),
      ...(base?.action ? { action: base.action } : {}),
      ...(base?.targetRef ? { targetRef: base.targetRef } : {}),
      op,
    }
  }

  async dispatch(
    intent: OutboundIntentRecord,
    opts: {
      opOverride?: Op
      channelOverride?: ExtensibleSendChannel
      fallbackConnector?: OutboundConnectorLike
    } = {},
  ): Promise<WriteResult> {
    const channel = opts.channelOverride ?? intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    const writer = this.writers.get(channel)
    const op = opts.opOverride ?? intent.op
    if (writer) {
      const actionIntent = this.toActionIntent({ ...intent, sendChannel: channel }, op)
      const raw = await writer.write(actionIntent, intent.grantVersion)
      return writeResultSchema.parse(raw)
    }
    if (opts.fallbackConnector) {
      const raw = await opts.fallbackConnector.write(intent.target, op, intent.idempotencyKey, intent.grantVersion)
      return writeResultSchema.parse(raw)
    }
    return { state: 'unsupported' }
  }

  async reconcile(
    intent: OutboundIntentRecord,
    opts: { fallbackConnector?: OutboundConnectorLike } = {},
  ): Promise<WriteResult> {
    const channel = intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    const writer = this.writers.get(channel)
    if (writer?.reconcile) {
      const raw = await writer.reconcile(intent.idempotencyKey)
      return writeResultSchema.parse(raw)
    }
    if (opts.fallbackConnector) {
      const raw = await opts.fallbackConnector.reconcile(intent.idempotencyKey)
      return writeResultSchema.parse(raw)
    }
    return { state: 'unknown' }
  }
}
