import { immutableSet } from '../sdk/collections.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ExtensibleSendChannel, Initiative, OutboundOp, SendChannel, SendMode } from '../domain.ts'
import { ensurePolicyAndChannelsSchema } from '../storage/migrations/index.ts'
import { OutboundError } from './intents.ts'
import type { RedLineHit } from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'

export type { ExtensibleSendChannel, Initiative, SendChannel, SendMode }

export const GLOBAL_DEFAULT_SEND_MODE: Exclude<SendMode, 'auto-60s'> = 'default'
export const GLOBAL_DEFAULT_INITIATIVE: Initiative = 'proactive'
export const AI_CLONE_SUFFIX = '〔AI分身 · h1〕'
export const LEGACY_AI_CLONE_SUFFIX = '〔AI分身〕'
export const AUTO_60S_WINDOW_MS = 60_000
export const AUTO_SILENT_PROMOTION_THRESHOLD = 10
export const AUTO_SILENT_WINDOW_DAYS = 14
export const AUTO_SILENT_WINDOW_MS = AUTO_SILENT_WINDOW_DAYS * 24 * 60 * 60 * 1000
export const DEFAULT_RISK_AUTO_MIN_JITTER_MS = 3_000
export const DEFAULT_RISK_AUTO_BAN_WARNING =
  'Auto-sending via an unofficial risk channel carries account restriction risk; an official channel writer is recommended.'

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
  channelRouter?: OutboundChannelRouter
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
  effectiveSendMode: SendMode
  requiresHumanApproval: boolean
  channel: ExtensibleSendChannel
  command: string
  cliArgs?: string[]
  appendAiCloneSuffix: boolean
  suffix: string
  undoWindowMs?: number
  jitterMs: number
  banRiskWarning?: string
  downgradedFrom?: SendMode
  downgradedReason?: string
}

const UNVERIFIED_TRUST_TAGS = immutableSet(['agent_dreamed', 'third_party_untrusted', 'external_untrusted'])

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

  const allowRisk = input.allowRiskAutoSend ?? false
  const routerDefaults = input.channelRouter?.getDefaults()
  const resolved = input.channelRouter
    ? input.channelRouter.resolveChannelForMode({
        ...(input.channel !== undefined ? { requestedChannel: input.channel } : {}),
        effectiveSendMode: effective,
        allowRiskAutoSend: allowRisk,
      })
    : {
        channel:
          input.channel
          ?? (isAuto(effective)
            ? (allowRisk ? (input.riskAutoChannel ?? routerDefaults?.riskAutoChannel ?? 'auto_risk') : (input.autoChannel ?? routerDefaults?.autoChannel ?? 'auto'))
            : (input.manualChannel ?? routerDefaults?.manualChannel ?? 'manual')),
        config: undefined,
      }

  const resolvedChannel = resolved.channel
  const channelCfg = resolved.config
  const isRisk =
    channelCfg?.isRiskChannel
    ?? (allowRisk && isAuto(effective) && !input.channel)

  if (effective === 'auto-silent' || effective === 'auto-60s') {
    const undoWindowMeta = effective === 'auto-60s' ? { undoWindowMs: AUTO_60S_WINDOW_MS } : {}
    const minRiskJitter = channelCfg?.minJitterMs ?? input.riskMinJitterMs ?? DEFAULT_RISK_AUTO_MIN_JITTER_MS
    const requestedJitter =
      input.requestedJitterMs !== undefined && Number.isFinite(input.requestedJitterMs)
        ? Math.floor(input.requestedJitterMs)
        : (isRisk ? minRiskJitter : 0)
    const jitterMs = isRisk ? Math.max(minRiskJitter, requestedJitter) : Math.max(0, requestedJitter)
    const cliArgs =
      channelCfg?.buildTransportArgs && input.idempotencyKey && input.chatId
        ? channelCfg.buildTransportArgs({
            target: input.chatId,
            text: applyAiCloneSuffix(input.text ?? ''),
            idempotencyKey: deriveChannelIdempotencyKey(input.idempotencyKey, 0),
            ...(input.replyMessageId !== undefined ? { replyMessageId: input.replyMessageId } : {}),
          })
        : undefined
    return {
      effectiveSendMode: effective,
      requiresHumanApproval: false,
      channel: resolvedChannel,
      command: 'pack',
      ...(cliArgs !== undefined ? { cliArgs } : {}),
      appendAiCloneSuffix: channelCfg?.appendAiCloneSuffix ?? true,
      suffix: AI_CLONE_SUFFIX,
      ...undoWindowMeta,
      jitterMs,
      ...(isRisk ? { banRiskWarning: channelCfg?.banRiskWarning ?? DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
      ...downgradeMeta,
    }
  }

  return {
    effectiveSendMode: effective,
    requiresHumanApproval: true,
    channel: resolvedChannel,
    command: 'pack',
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
    ensurePolicyAndChannelsSchema(this.db)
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
      const scopeKey = `send_mode:${contactRef}:${category}`
      const existing = this.db
        .prepare('SELECT value_json, revision FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?')
        .get(owner, scopeKey, 'send_mode_policy') as { value_json?: string; revision?: number } | undefined
      if (existing?.value_json) {
        let parsed: Record<string, unknown> = {}
        try { parsed = JSON.parse(existing.value_json) as Record<string, unknown> } catch { parsed = {} }
        this.db.prepare(`
          UPDATE policy_dials SET value_json = ?, revision = ?, updated_at = ?
          WHERE owner = ? AND scope_key = ? AND field = 'send_mode_policy'
        `).run(
          JSON.stringify({ ...parsed, contactRef, category, unmodified14dCount }),
          Number(existing.revision ?? 1) + 1,
          at,
          owner,
          scopeKey,
        )
      }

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

    const catRow = this.db
      .prepare('SELECT value_json, updated_at FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?')
      .get(normalizedOwner, `send_mode:${normalizedContact}:${normalizedCategory}`, 'send_mode_policy') as
      | { value_json?: string; updated_at?: number }
      | undefined
    const contactRows = this.db
      .prepare("SELECT field, value_json, updated_at FROM policy_dials WHERE owner = ? AND scope_key = ? AND field IN ('sendMode', 'initiative', 'send_mode', 'initiative_level') ORDER BY updated_at ASC, field DESC")
      .all(normalizedOwner, `contact:${normalizedContact}`) as Array<{ field: string; value_json: string; updated_at: number }>

    let initiative: Initiative = GLOBAL_DEFAULT_INITIATIVE
    let rawMode: SendMode = GLOBAL_DEFAULT_SEND_MODE
    let updatedAt = 0

    if (catRow?.value_json) {
      try {
        const parsed = JSON.parse(catRow.value_json) as { initiative?: unknown; sendMode?: unknown }
        if (parsed.initiative === 'strict' || parsed.initiative === 'normal' || parsed.initiative === 'proactive') {
          initiative = parsed.initiative
        }
        if (parsed.sendMode === 'strict' || parsed.sendMode === 'default' || parsed.sendMode === 'auto-60s' || parsed.sendMode === 'auto-silent') {
          rawMode = parsed.sendMode
        }
        updatedAt = Number(catRow.updated_at ?? 0)
      } catch {
        // use defaults
      }
    }

    const catUpdatedAt = catRow ? Number(catRow.updated_at ?? 0) : 0
    for (const c of contactRows) {
      if (Number(c.updated_at) < catUpdatedAt && catRow) continue
      try {
        const decoded = JSON.parse(c.value_json)
        if ((c.field === 'sendMode' || c.field === 'send_mode') && (decoded === 'strict' || decoded === 'default' || decoded === 'auto-60s' || decoded === 'auto-silent')) {
          rawMode = decoded
          updatedAt = Math.max(updatedAt, Number(c.updated_at))
        } else if (c.field === 'initiative' || c.field === 'initiative_level') {
          const mappedInit =
            decoded === 0 ? 'strict'
              : decoded === 1 ? 'normal'
                : typeof decoded === 'number' && decoded >= 2 ? 'proactive'
                  : (decoded === 'strict' || decoded === 'normal' || decoded === 'proactive') ? decoded : null
          if (mappedInit) {
            initiative = mappedInit
            updatedAt = Math.max(updatedAt, Number(c.updated_at))
          }
        }
      } catch {
        // ignore invalid dial json
      }
    }

    if ((rawMode === 'auto-silent' || rawMode === 'auto-60s') && initiative === 'strict') {
      const hasDemotion = this.db.prepare(`
        SELECT 1 FROM learning_proposals
        WHERE owner = ? AND scope_key = ? AND kind = 'initiative_demotion' AND created_at >= ?
        LIMIT 1
      `).get(normalizedOwner, `contact:${normalizedContact}`, catUpdatedAt)
      if (hasDemotion) rawMode = 'default'
    }

    if (!catRow && contactRows.length === 0) {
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
      initiative,
      sendMode: safeMode,
      unmodified14dCount,
      autoSilentEligible,
      updatedAt,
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

      const scopeKey = `send_mode:${contactRef}:${category}`
      this.db.prepare(`
        INSERT INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
        VALUES (?, ?, 'send_mode_policy', ?, 1, ?)
        ON CONFLICT(owner, scope_key, field) DO UPDATE SET
          value_json = excluded.value_json,
          revision = policy_dials.revision + 1,
          updated_at = excluded.updated_at
      `).run(
        owner,
        scopeKey,
        JSON.stringify({ contactRef, category, initiative, sendMode, unmodified14dCount }),
        at,
      )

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
        SELECT scope_key, value_json
        FROM policy_dials
        WHERE owner = ? AND field = 'send_mode_policy' AND scope_key LIKE 'send_mode:%'
        ORDER BY updated_at DESC, scope_key ASC
      `)
      .all(normalizedOwner) as Array<{ scope_key: string; value_json: string }>
    return rows.map(row => {
      let contactRef = ''
      let category = 'general'
      try {
        const parsed = JSON.parse(row.value_json) as { contactRef?: string; category?: string }
        contactRef = String(parsed.contactRef ?? '')
        category = String(parsed.category ?? 'general')
      } catch {
        const rest = row.scope_key.slice('send_mode:'.length)
        const lastColon = rest.lastIndexOf(':')
        contactRef = lastColon >= 0 ? rest.slice(0, lastColon) : rest
        category = lastColon >= 0 ? rest.slice(lastColon + 1) : 'general'
      }
      return this.getPolicy(normalizedOwner, contactRef, category, now)
    })
  }
}
