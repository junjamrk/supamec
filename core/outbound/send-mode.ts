import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { deriveFeishuIdempotencyKey } from '../connectors/feishu/write.ts'
import type { ExtensibleSendChannel, Initiative, Op, SendChannel, SendMode } from '../domain.ts'
import { OutboundError } from './intents.ts'
import type { RedLineHit } from './intents.ts'

export type { ExtensibleSendChannel, Initiative, SendChannel, SendMode }

export const GLOBAL_DEFAULT_SEND_MODE: Exclude<SendMode, 'auto-60s'> = 'default'
export const GLOBAL_DEFAULT_INITIATIVE: Initiative = 'normal'
export const AI_CLONE_SUFFIX = '〔AI分身 · h1〕'
export const LEGACY_AI_CLONE_SUFFIX = '〔AI分身〕'
export const AUTO_60S_WINDOW_MS = 60_000
export const AUTO_SILENT_PROMOTION_THRESHOLD = 10
export const AUTO_SILENT_WINDOW_DAYS = 14
export const AUTO_SILENT_WINDOW_MS = AUTO_SILENT_WINDOW_DAYS * 24 * 60 * 60 * 1000
export const LARKX_AUTO_MIN_JITTER_MS = 3_000
export const LARKX_AUTO_BAN_RISK_WARNING =
  'Auto-sending via larkx carries account ban risk; official lark-cli is recommended.'

export interface SendModePolicyRecord {
  owner: string
  contactRef: string
  category: string
  initiative: Initiative
  sendMode: SendMode
  unmodified14dCount: number
  autoSilentEligible: boolean
  updatedAt: number
}

export interface PromotionEventRecord {
  id: string
  owner: string
  contactRef: string
  category: string
  modified: boolean
  at: number
}

export interface SetSendModePolicyInput {
  owner: string
  contactRef: string
  category: string
  initiative?: Initiative
  sendMode: SendMode
  allowAuto60s?: boolean
  at: number
}

export interface RecordPromotionEventInput {
  id?: string
  owner: string
  contactRef: string
  category: string
  modified: boolean
  at: number
}

export interface ResolveSendPolicyInput {
  policy: Pick<SendModePolicyRecord, 'initiative' | 'sendMode' | 'autoSilentEligible'>
  requestedSendMode?: SendMode
  allowAuto60s?: boolean
  channel?: ExtensibleSendChannel
  isChildSession?: boolean
  redLines?: readonly RedLineHit[]
  memoryTrustTags?: readonly string[]
  breakerAllowed?: boolean
  allowLarkxAutoSend?: boolean
  requestedJitterMs?: number
  idempotencyKey?: string
  chatId?: string
  replyMessageId?: string
  text?: string
}

export interface SendTransportPlan {
  effectiveSendMode: SendMode
  requiresHumanApproval: boolean
  channel: ExtensibleSendChannel
  command: 'lark-cli' | 'larkx' | 'pack'
  cliArgs?: string[]
  appendAiCloneSuffix: boolean
  suffix: string
  undoWindowMs?: number
  jitterMs: number
  banRiskWarning?: string
  downgradedFrom?: SendMode
  downgradedReason?: string
}

const UNVERIFIED_TRUST_TAGS = new Set(['agent_dreamed', 'third_party_untrusted', 'external_untrusted'])

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  }
  return value
}

function validTime(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('Expected a valid host timestamp in milliseconds')
  }
  return value
}

export function normalizeSendModeInput(mode: string): SendMode {
  if (mode === 'auto') return 'auto-60s'
  if (mode === 'strict' || mode === 'default' || mode === 'auto-60s' || mode === 'auto-silent') {
    return mode
  }
  throw new OutboundError(400, 'invalid_state', `Unsupported SendMode: ${String(mode)}`)
}

export function assertSendModeAllowed(
  mode: SendMode | 'auto',
  opts: { allowAuto60s?: boolean } = {},
): asserts mode is SendMode {
  const normalized = mode === 'auto' ? 'auto-60s' : mode
  if (normalized === 'auto-60s' && opts.allowAuto60s !== true) {
    throw new OutboundError(400, 'invalid_state', "SendMode 'auto-60s' is globally disallowed")
  }
  if (normalized !== 'strict' && normalized !== 'default' && normalized !== 'auto-60s' && normalized !== 'auto-silent') {
    throw new OutboundError(400, 'invalid_state', `Unsupported SendMode: ${String(mode)}`)
  }
}

export function applyAiCloneSuffix(text: string): string {
  const trimmed = text.trimEnd()
  if (trimmed.endsWith(AI_CLONE_SUFFIX)) return trimmed
  if (trimmed.length === 0) return AI_CLONE_SUFFIX
  return `${trimmed} ${AI_CLONE_SUFFIX}`
}

export function applyAiCloneSuffixToOp(op: Op): Op {
  if (op.kind === 'send' || op.kind === 'reply') {
    return { ...op, text: applyAiCloneSuffix(op.text) }
  }
  return op
}

export function buildAutoSendLarkCliArgs(input: {
  chatId: string
  text: string
  idempotencyKey: string
  replyMessageId?: string
  profile?: string
}): string[] {
  const derivedKey = deriveFeishuIdempotencyKey(input.idempotencyKey, 0)
  const finalText = applyAiCloneSuffix(input.text)
  const args: string[] = []
  if (input.profile) {
    args.push(`--profile=${input.profile}`)
  }
  if (input.replyMessageId) {
    args.push('im', '+messages-reply', '--message-id', input.replyMessageId, '--text', finalText)
  } else {
    args.push('im', '+messages-send', '--chat-id', input.chatId, '--text', finalText)
  }
  args.push('--as', 'user', '--idempotency-key', derivedKey, '--format', 'json')
  return args
}

export function resolveSendPolicy(input: ResolveSendPolicyInput): SendTransportPlan {
  const requested = input.requestedSendMode ?? input.policy.sendMode
  assertSendModeAllowed(requested, { allowAuto60s: input.allowAuto60s })

  let effective: SendMode = requested
  let downgradedFrom: SendMode | undefined
  let downgradedReason: string | undefined

  const isAuto = (m: SendMode): boolean => m === 'auto-silent' || m === 'auto-60s'

  const downgradeTo = (next: 'strict' | 'default', reason: string) => {
    if (isAuto(effective)) {
      downgradedFrom = effective
      downgradedReason = reason
      effective = next
    } else if (next === 'strict' && effective === 'default') {
      downgradedFrom = effective
      downgradedReason = reason
      effective = next
    }
  }

  if (effective === 'auto-60s' && input.allowAuto60s !== true) {
    downgradeTo('default', 'auto_60s_disabled')
  }
  if (input.policy.initiative === 'strict' && isAuto(effective)) {
    downgradeTo('strict', 'strict_initiative_blocks_auto_send')
  }
  if (input.isChildSession === true && isAuto(effective)) {
    downgradeTo('default', 'child_session_auto_blocked')
  }
  if (!input.policy.autoSilentEligible && effective === 'auto-silent') {
    downgradeTo('default', 'auto_silent_promotion_threshold_not_met')
  }
  if (input.redLines && input.redLines.length > 0 && isAuto(effective)) {
    downgradeTo('default', 'red_line_requires_owner_confirmation')
  }
  if (input.memoryTrustTags?.some(tag => UNVERIFIED_TRUST_TAGS.has(tag)) && isAuto(effective)) {
    downgradeTo('default', 'unverified_memory_trust')
  }
  if (input.breakerAllowed === false && isAuto(effective)) {
    downgradeTo('default', 'stream_breaker_blocked')
  }

  const downgradeMeta =
    downgradedFrom !== undefined && downgradedReason !== undefined
      ? { downgradedFrom, downgradedReason }
      : {}

  const customNonFeishuChannel =
    input.channel !== undefined
    && input.channel !== 'lark_cli_auto'
    && input.channel !== 'larkx_manual'
    && input.channel !== 'larkx_auto_risk'
      ? input.channel
      : undefined

  if (effective === 'auto-silent' || effective === 'auto-60s') {
    const undoWindowMeta = effective === 'auto-60s' ? { undoWindowMs: AUTO_60S_WINDOW_MS } : {}
    if (customNonFeishuChannel) {
      return {
        effectiveSendMode: effective,
        requiresHumanApproval: false,
        channel: customNonFeishuChannel,
        command: 'pack',
        appendAiCloneSuffix: true,
        suffix: AI_CLONE_SUFFIX,
        ...undoWindowMeta,
        jitterMs: 0,
        ...downgradeMeta,
      }
    }
    const useLarkx = input.allowLarkxAutoSend === true
    if (useLarkx) {
      const requestedJitter =
        input.requestedJitterMs !== undefined && Number.isFinite(input.requestedJitterMs)
          ? Math.floor(input.requestedJitterMs)
          : LARKX_AUTO_MIN_JITTER_MS
      const jitterMs = Math.max(LARKX_AUTO_MIN_JITTER_MS, requestedJitter)
      return {
        effectiveSendMode: effective,
        requiresHumanApproval: false,
        channel: 'larkx_auto_risk',
        command: 'larkx',
        appendAiCloneSuffix: true,
        suffix: AI_CLONE_SUFFIX,
        ...undoWindowMeta,
        jitterMs,
        banRiskWarning: LARKX_AUTO_BAN_RISK_WARNING,
        ...downgradeMeta,
      }
    }
    const cliArgs =
      input.idempotencyKey && input.chatId
        ? buildAutoSendLarkCliArgs({
          chatId: input.chatId,
          text: input.text ?? '',
          idempotencyKey: input.idempotencyKey,
          ...(input.replyMessageId !== undefined ? { replyMessageId: input.replyMessageId } : {}),
        })
        : undefined
    return {
      effectiveSendMode: effective,
      requiresHumanApproval: false,
      channel: 'lark_cli_auto',
      command: 'lark-cli',
      ...(cliArgs !== undefined ? { cliArgs } : {}),
      appendAiCloneSuffix: true,
      suffix: AI_CLONE_SUFFIX,
      ...undoWindowMeta,
      jitterMs: 0,
      ...downgradeMeta,
    }
  }

  return {
    effectiveSendMode: effective,
    requiresHumanApproval: true,
    channel: customNonFeishuChannel ?? 'larkx_manual',
    command: customNonFeishuChannel ? 'pack' : 'larkx',
    appendAiCloneSuffix: false,
    suffix: '',
    jitterMs: 0,
    ...downgradeMeta,
  }
}

export class SendModeStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT send_mode_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE send_mode_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO send_mode_write; RELEASE send_mode_write' : 'ROLLBACK')
      throw error
    }
  }

  countUnmodified14d(owner: string, contactRef: string, category: string, nowMs: number): number {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedContact = requireText(contactRef, 'contactRef')
    const normalizedCategory = requireText(category, 'category')
    const now = validTime(nowMs)
    const cutoff = now - AUTO_SILENT_WINDOW_MS
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM send_mode_promotion_events
        WHERE owner = ? AND contact_ref = ? AND category = ?
          AND modified = 0 AND at >= ? AND at <= ?
      `)
      .get(normalizedOwner, normalizedContact, normalizedCategory, cutoff, now)
    return Number(row?.count ?? 0)
  }

  isAutoSilentEligible(owner: string, contactRef: string, category: string, nowMs: number): boolean {
    return this.countUnmodified14d(owner, contactRef, category, nowMs) >= AUTO_SILENT_PROMOTION_THRESHOLD
  }

  recordPromotionEvent(input: RecordPromotionEventInput): {
    event: PromotionEventRecord
    unmodified14dCount: number
    autoSilentEligible: boolean
  } {
    const owner = requireText(input.owner, 'owner')
    const contactRef = requireText(input.contactRef, 'contactRef')
    const category = requireText(input.category, 'category')
    const at = validTime(input.at)
    const id = input.id?.trim() || randomUUID()
    const modifiedFlag = input.modified ? 1 : 0

    return this.write(() => {
      this.db
        .prepare(`
          INSERT INTO send_mode_promotion_events (id, owner, contact_ref, category, modified, at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(id, owner, contactRef, category, modifiedFlag, at)

      const unmodified14dCount = this.countUnmodified14d(owner, contactRef, category, at)
      this.db
        .prepare(`
          UPDATE outbound_send_modes
          SET unmodified_14d_count = ?, updated_at = ?
          WHERE owner = ? AND contact_ref = ? AND category = ?
        `)
        .run(unmodified14dCount, at, owner, contactRef, category)

      return {
        event: { id, owner, contactRef, category, modified: input.modified, at },
        unmodified14dCount,
        autoSilentEligible: unmodified14dCount >= AUTO_SILENT_PROMOTION_THRESHOLD,
      }
    })
  }

  getPolicy(
    owner: string,
    contactRef: string,
    category: string,
    nowMs: number,
    opts: { allowAuto60s?: boolean } = {},
  ): SendModePolicyRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedContact = requireText(contactRef, 'contactRef')
    const normalizedCategory = requireText(category, 'category')
    const now = validTime(nowMs)
    const unmodified14dCount = this.countUnmodified14d(normalizedOwner, normalizedContact, normalizedCategory, now)
    const autoSilentEligible = unmodified14dCount >= AUTO_SILENT_PROMOTION_THRESHOLD

    const row = this.db
      .prepare(`
        SELECT initiative, send_mode, updated_at
        FROM outbound_send_modes
        WHERE owner = ? AND contact_ref = ? AND category = ?
      `)
      .get(normalizedOwner, normalizedContact, normalizedCategory)

    if (!row) {
      return {
        owner: normalizedOwner,
        contactRef: normalizedContact,
        category: normalizedCategory,
        initiative: GLOBAL_DEFAULT_INITIATIVE,
        sendMode: GLOBAL_DEFAULT_SEND_MODE,
        unmodified14dCount,
        autoSilentEligible,
        updatedAt: 0,
      }
    }

    const rawMode = String(row.send_mode) as SendMode
    const safeMode: SendMode =
      rawMode === 'auto-60s' && opts.allowAuto60s !== true
        ? GLOBAL_DEFAULT_SEND_MODE
        : rawMode === 'auto-silent' && !autoSilentEligible
          ? GLOBAL_DEFAULT_SEND_MODE
          : rawMode

    return {
      owner: normalizedOwner,
      contactRef: normalizedContact,
      category: normalizedCategory,
      initiative: String(row.initiative) as Initiative,
      sendMode: safeMode,
      unmodified14dCount,
      autoSilentEligible,
      updatedAt: Number(row.updated_at),
    }
  }

  setPolicy(input: SetSendModePolicyInput): SendModePolicyRecord {
    const owner = requireText(input.owner, 'owner')
    const contactRef = requireText(input.contactRef, 'contactRef')
    const category = requireText(input.category, 'category')
    const at = validTime(input.at)
    const initiative: Initiative = input.initiative ?? GLOBAL_DEFAULT_INITIATIVE
    const sendMode = input.sendMode
    assertSendModeAllowed(sendMode, { allowAuto60s: input.allowAuto60s })

    return this.write(() => {
      const unmodified14dCount = this.countUnmodified14d(owner, contactRef, category, at)
      const autoSilentEligible = unmodified14dCount >= AUTO_SILENT_PROMOTION_THRESHOLD

      if (sendMode === 'auto-silent' && !autoSilentEligible) {
        throw new OutboundError(
          409,
          'conflict',
          `SendMode 'auto-silent' requires >= ${AUTO_SILENT_PROMOTION_THRESHOLD} unmodified drafts in trailing ${AUTO_SILENT_WINDOW_DAYS} days (current: ${unmodified14dCount})`,
        )
      }
      if (initiative === 'strict' && (sendMode === 'auto-silent' || sendMode === 'auto-60s')) {
        throw new OutboundError(
          409,
          'conflict',
          `Initiative 'strict' cannot be combined with SendMode '${sendMode}'`,
        )
      }

      this.db
        .prepare(`
          INSERT INTO outbound_send_modes (
            owner, contact_ref, category, initiative, send_mode, unmodified_14d_count, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner, contact_ref, category) DO UPDATE SET
            initiative = excluded.initiative,
            send_mode = excluded.send_mode,
            unmodified_14d_count = excluded.unmodified_14d_count,
            updated_at = excluded.updated_at
        `)
        .run(owner, contactRef, category, initiative, sendMode, unmodified14dCount, at)

      return {
        owner,
        contactRef,
        category,
        initiative,
        sendMode,
        unmodified14dCount,
        autoSilentEligible,
        updatedAt: at,
      }
    })
  }

  listPolicies(owner: string, nowMs: number): SendModePolicyRecord[] {
    const normalizedOwner = requireText(owner, 'owner')
    const now = validTime(nowMs)
    const rows = this.db
      .prepare(`
        SELECT contact_ref, category
        FROM outbound_send_modes
        WHERE owner = ?
        ORDER BY updated_at DESC, contact_ref ASC, category ASC
      `)
      .all(normalizedOwner)
    return rows.map(row => this.getPolicy(normalizedOwner, String(row.contact_ref), String(row.category), now))
  }
}
