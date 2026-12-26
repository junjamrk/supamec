import { isAutoLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import type { DatabaseSync } from 'node:sqlite'
import type {
  WorkPagePublisher,
  ChannelWriter,
  ChannelWriterPreview,
  ChannelWriterRedlineResult,
  ExtensionPack,
  OutboundDriftWarning,
} from '../pack-ports.ts'
import {
  domainActionIntentToActionIntent,
  type ActionIntent,
  type ExtensibleSendChannel,
  type OutboundOp,
  type Ref,
} from '../domain.ts'
import { writeResultSchema, type ManualDelivery, type SentRecord, type UserSessionConnector, type WriteResult } from '../ports.ts'
import { isSourceIntent } from './intent-policy.ts'
import { scanOutboundDrift } from './drift-guard.ts'
import { extractDomainIntentText, extractOpText } from './intent-policy.ts'
import { type OutboundIntentRecord } from './intent-types.ts'

/** The claim stored target, words and time before the source was called. That is what a restarted source looks for. */
function sentRecord({ target, op, effectiveText, grantVersion: grant, submittedAt }: OutboundIntentRecord): SentRecord | undefined {
  if (submittedAt === null || (op.kind !== 'send' && op.kind !== 'reply')) return
  return { target, op: { ...op, text: effectiveText ?? op.text }, grant, at: submittedAt }
}

export type OutboundConnectorLike = Pick<UserSessionConnector, 'write' | 'reconcile'>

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
 * to Pack-registered `ChannelWriter`s (`core/pack-ports.ts`).
 */
export class OutboundChannelRouter {
  private readonly manualTargets = new Map<Ref, ManualDelivery | null>()

  registerManualDelivery(route: ManualDelivery, enabled: boolean): void {
    for (const target of route.targets) {
      if (this.manualTargets.has(target)) throw new Error('Conflicting manual delivery targets')
      this.manualTargets.set(target, enabled ? route : null)
    }
  }

  requiresManualDelivery(target: Ref) { return this.manualTargets.has(target) }
  manualGrant(target: Ref) { return this.manualTargets.get(target)?.grantVersion }

  private readonly packChannels = new Map<string, Map<string, { writer?: ChannelWriter; config: ChannelTransportConfig }>>()
  private readonly disabledPackChannels = new Set<string>()
  private readonly overrides = new Map<string, ChannelWriter>()
  private readonly writers = new Map<string, ChannelWriter>()
  private readonly configs = new Map<string, ChannelTransportConfig>()
  private readonly publishWorkPage?: WorkPagePublisher
  private driftDb?: DatabaseSync
  private defaults: ChannelPolicyDefaults = {
    manualChannel: 'manual',
    autoChannel: 'auto',
    riskAutoChannel: 'auto_risk',
    riskMinJitterMs: 3_000,
  }

  constructor(opts?: { db?: DatabaseSync; publishWorkPage?: WorkPagePublisher }) {
    this.publishWorkPage = opts?.publishWorkPage
    this.driftDb = opts?.db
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
    this.overrides.set(id, writer)
    if (this.disabledPackChannels.has(id)) return
    this.writers.set(id, writer)
    if (config) {
      this.configs.set(id, { ...config, channelId: id })
    } else if (!this.configs.has(id)) {
      this.configs.set(id, { channelId: id })
    }
  }

  unregisterWriter(channelId: ExtensibleSendChannel): boolean {
    this.overrides.delete(channelId)
    return this.writers.delete(channelId)
  }

  registerChannelConfig(config: ChannelTransportConfig): void {
    const id = config.channelId.trim()
    if (!id) throw new Error('ChannelTransportConfig channelId must be non-empty')
    this.configs.set(id, { ...config, channelId: id })
  }

  disablePackChannel(id: string): void {
    if (this.packChannels.has(id)) return
    this.disabledPackChannels.add(id)
    this.writers.delete(id)
    this.configs.delete(id)
  }

  getChannelConfig(channelId: ExtensibleSendChannel): ChannelTransportConfig | undefined {
    return this.configs.get(channelId)
  }

  registerPack(pack: ExtensionPack): void {
    for (const ch of pack.channels ?? []) {
      this.registerChannelConfig({
        channelId: ch.channelId,
        kind: ch.kind,
        requiresHumanApproval: ch.requiresRedlineCheck,
      })
    }
    for (const writer of pack.channelWriters ?? []) this.registerWriter(writer)
    if (this.publishWorkPage && pack.bindWorkPagePublisher) {
      for (const writer of pack.bindWorkPagePublisher(this.publishWorkPage)) this.registerWriter(writer)
    }
  }

  mountPack(pack: ExtensionPack): () => void {
    const staged = new OutboundChannelRouter({ publishWorkPage: this.publishWorkPage })
    staged.registerPack(pack)
    const ids = staged.listChannels()
    // A domain pack and its provider can intentionally contribute the same channel.
    // Preserve the registry's cold-start precedence on hot reload as well.
    const refresh = (id: string) => {
      const layers = [...(this.packChannels.get(id) ?? [])].sort(([a], [b]) => a.localeCompare(b)).map(([, layer]) => layer)
      const config = layers.at(-1)?.config
      const writer = config ? (this.overrides.get(id) ?? layers.findLast(layer => layer.writer)?.writer) : undefined
      if (config) {
        this.configs.set(id, config)
        this.disabledPackChannels.delete(id)
      } else {
        this.configs.delete(id)
        this.disabledPackChannels.add(id)
      }
      if (writer) this.writers.set(id, writer)
      else this.writers.delete(id)
    }
    for (const id of ids) {
      const layers = this.packChannels.get(id) ?? new Map()
      this.packChannels.set(id, layers)
      layers.set(pack.id, { config: staged.configs.get(id)!, writer: staged.writers.get(id) })
      refresh(id)
    }
    return () => {
      for (const id of ids) {
        const layers = this.packChannels.get(id)!
        layers.delete(pack.id)
        if (!layers.size) this.packChannels.delete(id)
        refresh(id)
      }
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
    level: AutonomyLevel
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
    if (isAutoLevel(opts.level)) {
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

  toActionIntent(intent: OutboundIntentRecord, opOverride?: OutboundOp): ActionIntent {
    const op = opOverride ?? intent.op
    const domainIntent = intent.domainIntent ?? intent.actionIntent?.domainIntent
    const base = intent.actionIntent ?? (domainIntent ? domainActionIntentToActionIntent(domainIntent) : undefined)
    const channel = intent.sendChannel ?? base?.channel ?? this.defaults.manualChannel
    if (op.kind === 'action' && base) {
      return {
        ...base, channel, idempotencyKey: intent.idempotencyKey,
        redLines: [...new Set([...base.redLines, ...intent.redLines.map(r => r.code)])],
      }
    }
    if (op.kind === 'action') throw new Error('Missing writer action')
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
      redLines: [...new Set([...(base?.redLines ?? []), ...intent.redLines.map(r => r.code)])],
      idempotencyKey: intent.idempotencyKey,
      ...(base?.reversibility ? { reversibility: base.reversibility } : {}),
      ...(base?.action ? { action: base.action } : {}),
      ...(base?.targetRef ? { targetRef: base.targetRef } : {}),
      op,
      ...(domainIntent ? { domainIntent } : {}),
    }
  }

  async previewDiff(
    intent: OutboundIntentRecord,
    opts: {
      opOverride?: OutboundOp
      channelOverride?: ExtensibleSendChannel
      db?: DatabaseSync
      situationId?: string
      driftWarning?: OutboundDriftWarning
    } = {},
  ): Promise<ChannelWriterPreview | null> {
    const channel = opts.channelOverride ?? intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    const writer = this.writers.get(channel)
    if (!writer) return null
    const op = opts.opOverride ?? intent.op
    const actionIntent = this.toActionIntent({ ...intent, sendChannel: channel }, op)
    const preview: ChannelWriterPreview = writer.previewDiff
      ? await writer.previewDiff(actionIntent)
      : {
          summary: `${actionIntent.kind} -> ${actionIntent.target}`,
          target: actionIntent.target,
        }
    const driftDb = opts.db ?? this.driftDb
    const scanText = extractOpText(op) || extractDomainIntentText(intent.domainIntent ?? intent.actionIntent?.domainIntent)
    const driftWarning = opts.driftWarning
      ?? preview.driftWarning
      ?? (driftDb && scanText.trim().length > 0
        ? scanOutboundDrift({
            db: driftDb,
            owner: intent.owner,
            text: scanText,
            situationId: opts.situationId ?? intent.contextScopeKey,
          })
        : undefined)
    if (driftWarning && !preview.driftWarning) {
      return { ...preview, driftWarning }
    }
    return preview
  }

  async checkRedlines(
    intent: OutboundIntentRecord,
    opts: {
      opOverride?: OutboundOp
      channelOverride?: ExtensibleSendChannel
    } = {},
  ): Promise<ChannelWriterRedlineResult | null> {
    const channel = opts.channelOverride ?? intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    const writer = this.writers.get(channel)
    if (!writer?.redlineCheck) return null
    const op = opts.opOverride ?? intent.op
    const actionIntent = this.toActionIntent({ ...intent, sendChannel: channel }, op)
    return await writer.redlineCheck(actionIntent)
  }

  mayFallback(channel: ExtensibleSendChannel): boolean {
    if (channel.startsWith('source.') || this.disabledPackChannels.has(channel)) return false
    const configured = this.configs.get(channel)
    if (configured?.kind && configured.kind !== 'im') return false
    return channel === this.defaults.manualChannel || channel === this.defaults.autoChannel || channel === this.defaults.riskAutoChannel
  }

  private invalidActionRoute(intent: OutboundIntentRecord, channel: ExtensibleSendChannel) {
    return intent.op.kind === 'action' && (intent.actionIntent?.channel !== channel ||
      this.getChannelConfig(channel)?.kind === 'im' || this.mayFallback(channel) ||
      this.requiresManualDelivery(intent.target) || intent.grantVersion.startsWith('manual-only:v1:'))
  }

  async dispatch(
    intent: OutboundIntentRecord,
    opts: {
      opOverride?: OutboundOp
      channelOverride?: ExtensibleSendChannel
      fallbackConnector?: OutboundConnectorLike
      checkedSourceWriter?: ChannelWriter
      canWrite?: () => boolean
    } = {},
  ): Promise<WriteResult> {
    const channel = opts.channelOverride ?? intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    const writer = this.writers.get(channel)
    const op = opts.opOverride ?? intent.op
    if (this.invalidActionRoute(intent, channel) || (intent.op.kind === 'action') !== (op.kind === 'action')) {
      return { state: 'denied' }
    }
    const source = isSourceIntent(intent) || channel.startsWith('source.')
    if (source && (!writer || writer !== opts.checkedSourceWriter || channel !== intent.sendChannel ||
        !channel.startsWith('source.') || !intent.grantVersion.startsWith('source:') || intent.state !== 'submitted' ||
        intent.approvedAt === null || intent.actionIntent || intent.domainIntent ||
        (op.kind !== 'send' && op.kind !== 'reply') || (intent.redLines.length && !intent.acknowledgedRedLines))) {
      return { state: 'denied' }
    }
    const manual = this.manualTargets.get(intent.target)
    // An account may have been uninstalled between approval and recovery.
    // A bound grant must never be sent through the current default writer.
    if (manual !== undefined || intent.grantVersion.startsWith('manual-only:v1:')) {
      if (!manual || op.kind === 'action' || channel !== this.defaults.manualChannel || intent.state !== 'submitted' ||
          (intent.autonomy !== undefined && isAutoLevel(intent.autonomy)) || intent.approvedAt == null ||
          intent.grantVersion !== manual.grantVersion || intent.domainIntent || intent.actionIntent?.domainIntent ||
          (intent.redLines.length && !intent.acknowledgedRedLines)) return {state:'denied'}
      return writeResultSchema.parse(await manual.submit(intent, op))
    }
    if (writer) {
      const actionIntent = this.toActionIntent({ ...intent, sendChannel: channel }, op)
      // The gate checked this exact source writer before its final permission check and atomic claim.
      if (!source && writer.redlineCheck) {
        const redline = await writer.redlineCheck(actionIntent)
        if (redline.blocked) {
          return { state: 'denied' }
        }
      }
      const automaticAudience = source && intent.autonomy && isAutoLevel(intent.autonomy) ? intent.audience : undefined
      if (opts.canWrite && !opts.canWrite()) return { state: 'denied' }
      const raw = await writer.write(actionIntent, intent.grantVersion, automaticAudience, opts.canWrite)
      return writeResultSchema.parse(raw)
    }
    if (intent.op.kind !== 'action' && opts.fallbackConnector && this.mayFallback(channel)) {
      if (op.kind === 'action') return { state: 'denied' }
      const raw = await opts.fallbackConnector.write(intent.target, op, intent.idempotencyKey, intent.grantVersion, undefined, opts.canWrite)
      return writeResultSchema.parse(raw)
    }
    return { state: 'unsupported' }
  }

  async reconcile(
    intent: OutboundIntentRecord,
    opts: { fallbackConnector?: OutboundConnectorLike } = {},
  ): Promise<WriteResult> {
    const channel = intent.sendChannel ?? intent.actionIntent?.channel ?? this.defaults.manualChannel
    if (this.invalidActionRoute(intent, channel)) return { state: 'unknown' }
    const manual = this.manualTargets.get(intent.target)
    if (manual !== undefined || intent.grantVersion.startsWith('manual-only:v1:')) {
      if (!manual || intent.approvedAt == null || intent.grantVersion !== manual.grantVersion ||
          (intent.autonomy !== undefined && isAutoLevel(intent.autonomy))) return {state:'unknown'}
      return writeResultSchema.parse(await manual.inspect(intent))
    }
    const writer = this.writers.get(channel)
    if (writer?.reconcile) {
      const raw = await writer.reconcile(intent.idempotencyKey, isSourceIntent(intent) ? sentRecord(intent) : undefined)
      return writeResultSchema.parse(raw)
    }
    if (writer) return { state: 'unknown' }
    if (intent.op.kind !== 'action' && opts.fallbackConnector && this.mayFallback(channel)) {
      const raw = await opts.fallbackConnector.reconcile(intent.idempotencyKey)
      return writeResultSchema.parse(raw)
    }
    return { state: 'unknown' }
  }
}
