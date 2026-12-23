import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import type { ExtensibleSendChannel, InitiativeLevel, OutboundOp, SendChannel } from '../domain.ts'
import { AUTO_UNDO_WINDOW_MS, isAutoLevel, stricterLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import type { RedLineHit } from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'

export type { ExtensibleSendChannel, SendChannel }

/**
 * Turns the autonomy level that applies to one send into a transport plan. The level comes from the
 * owner (matrix cell or a scope override on the policy dials); everything here only lowers it.
 */
export const DEFAULT_SEND_LEVEL: AutonomyLevel = 'ask'
export const AI_CLONE_SUFFIX = '〔AI分身 · h1〕'
export const LEGACY_AI_CLONE_SUFFIX = '〔AI分身〕'
export const DEFAULT_RISK_AUTO_MIN_JITTER_MS = 3_000
export const DEFAULT_RISK_AUTO_BAN_WARNING =
  'Auto-sending via an unofficial risk channel carries account restriction risk; an official channel writer is recommended.'

export interface ResolveSendPolicyInput {
  /** The configured level for this send and the owner's notification initiative. */
  policy: { level: AutonomyLevel; initiative: InitiativeLevel }
  /** A caller may ask for less than the configured level, never more. */
  requestedLevel?: AutonomyLevel
  channel?: ExtensibleSendChannel
  channelRouter?: OutboundChannelRouter
  showAiLabel?: boolean
  manualChannel?: ExtensibleSendChannel
  autoChannel?: ExtensibleSendChannel
  riskAutoChannel?: ExtensibleSendChannel
  riskMinJitterMs?: number
  isChildSession?: boolean
  redLines?: readonly RedLineHit[]
  memoryTrustTags?: readonly string[]
  breakerAllowed?: boolean
  allowRiskAutoSend?: boolean
  requestedJitterMs?: number
  idempotencyKey?: string
  chatId?: string
  replyMessageId?: string
  text?: string
}

export interface SendTransportPlan {
  level: AutonomyLevel
  requiresHumanApproval: boolean
  channel: ExtensibleSendChannel
  command: string
  cliArgs?: string[]
  appendAiCloneSuffix: boolean
  suffix: string
  undoWindowMs?: number
  jitterMs: number
  banRiskWarning?: string
  downgradedFrom?: AutonomyLevel
  downgradedReason?: string
}

const UNVERIFIED_TRUST_TAGS = immutableSet(['agent_dreamed', 'third_party_untrusted', 'external_untrusted'])

export function applyAiCloneSuffix(text: string): string {
  const trimmed = text.trimEnd()
  if (trimmed.endsWith(AI_CLONE_SUFFIX)) return trimmed
  if (trimmed.length === 0) return AI_CLONE_SUFFIX
  return `${trimmed} ${AI_CLONE_SUFFIX}`
}

export function applyAiCloneSuffixToOp(op: OutboundOp): OutboundOp {
  if (op.kind === 'send' || op.kind === 'reply') {
    return { ...op, text: applyAiCloneSuffix(op.text) }
  }
  return op
}

export function deriveChannelIdempotencyKey(idemKey: string, opIndex = 0): string {
  if (typeof idemKey !== 'string' || idemKey.length === 0) {
    throw new TypeError('Idempotency key must be a non-empty string')
  }
  if (!Number.isSafeInteger(opIndex) || opIndex < 0) {
    throw new RangeError('Operation index must be a non-negative safe integer')
  }
  const hex = createHash('sha256').update(`${idemKey}:${opIndex}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function resolveSendPolicy(input: ResolveSendPolicyInput): SendTransportPlan {
  let effective: AutonomyLevel = input.requestedLevel !== undefined
    ? stricterLevel(input.requestedLevel, input.policy.level)
    : input.policy.level
  let downgradedFrom: AutonomyLevel | undefined
  let downgradedReason: string | undefined

  const capAt = (ceiling: AutonomyLevel, reason: string) => {
    const next = stricterLevel(effective, ceiling)
    if (next === effective) return
    downgradedFrom ??= effective
    downgradedReason = reason
    effective = next
  }

  // Initiative is the notification axis; at 0 the agent takes no initiative at all, so nothing auto-sends.
  if (input.policy.initiative === 0) capAt('draft', 'initiative_off_blocks_auto_send')
  if (input.isChildSession === true) capAt('ask', 'child_session_auto_blocked')
  if (input.redLines && input.redLines.length > 0) capAt('ask', 'red_line_requires_owner_confirmation')
  if (input.memoryTrustTags?.some(tag => UNVERIFIED_TRUST_TAGS.has(tag))) capAt('ask', 'unverified_memory_trust')
  if (input.breakerAllowed === false) capAt('ask', 'stream_breaker_blocked')

  const allowRisk = input.allowRiskAutoSend ?? false
  const routerDefaults = input.channelRouter?.getDefaults()
  if (input.channel && !allowRisk && (input.channelRouter?.getChannelConfig(input.channel)?.isRiskChannel ||
      input.channel === (input.riskAutoChannel ?? routerDefaults?.riskAutoChannel ?? 'auto_risk'))) {
    capAt('ask', 'risk_auto_send_disabled')
  }

  const downgradeMeta =
    downgradedFrom !== undefined && downgradedReason !== undefined
      ? { downgradedFrom, downgradedReason }
      : {}

  const resolved = input.channelRouter
    ? input.channelRouter.resolveChannelForMode({
        ...(input.channel !== undefined ? { requestedChannel: input.channel } : {}),
        level: effective,
        allowRiskAutoSend: allowRisk,
      })
    : {
        channel:
          input.channel
          ?? (isAutoLevel(effective)
            ? (allowRisk ? (input.riskAutoChannel ?? routerDefaults?.riskAutoChannel ?? 'auto_risk') : (input.autoChannel ?? routerDefaults?.autoChannel ?? 'auto'))
            : (input.manualChannel ?? routerDefaults?.manualChannel ?? 'manual')),
        config: undefined,
      }

  const resolvedChannel = resolved.channel
  const channelCfg = resolved.config
  const isRisk =
    channelCfg?.isRiskChannel
    ?? (resolvedChannel === (input.riskAutoChannel ?? routerDefaults?.riskAutoChannel ?? 'auto_risk'))

  if (isAutoLevel(effective)) {
    const undoWindowMeta = effective === 'auto_undo' ? { undoWindowMs: AUTO_UNDO_WINDOW_MS } : {}
    const minRiskJitter = channelCfg?.minJitterMs ?? input.riskMinJitterMs ?? DEFAULT_RISK_AUTO_MIN_JITTER_MS
    const requestedJitter =
      input.requestedJitterMs !== undefined && Number.isFinite(input.requestedJitterMs)
        ? Math.floor(input.requestedJitterMs)
        : (isRisk ? minRiskJitter : 0)
    const jitterMs = isRisk ? Math.max(minRiskJitter, requestedJitter) : Math.max(0, requestedJitter)
    const appendAiCloneSuffix = channelCfg?.appendAiCloneSuffix !== false && input.showAiLabel !== false
    const cliArgs =
      channelCfg?.buildTransportArgs && input.idempotencyKey && input.chatId
        ? channelCfg.buildTransportArgs({
            target: input.chatId,
            text: appendAiCloneSuffix ? applyAiCloneSuffix(input.text ?? '') : input.text ?? '',
            idempotencyKey: deriveChannelIdempotencyKey(input.idempotencyKey, 0),
            ...(input.replyMessageId !== undefined ? { replyMessageId: input.replyMessageId } : {}),
          })
        : undefined
    return {
      level: effective,
      requiresHumanApproval: false,
      channel: resolvedChannel,
      command: 'pack',
      ...(cliArgs !== undefined ? { cliArgs } : {}),
      appendAiCloneSuffix,
      suffix: appendAiCloneSuffix ? AI_CLONE_SUFFIX : '',
      ...undoWindowMeta,
      jitterMs,
      ...(isRisk ? { banRiskWarning: channelCfg?.banRiskWarning ?? DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
      ...downgradeMeta,
    }
  }

  return {
    level: effective,
    requiresHumanApproval: true,
    channel: resolvedChannel,
    command: 'pack',
    appendAiCloneSuffix: false,
    suffix: '',
    jitterMs: 0,
    ...downgradeMeta,
  }
}
