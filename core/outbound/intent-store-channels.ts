import { legacyRiskFlag } from '../storage/migrations/outbound-and-proactivity.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import {
  actionIntentSchema,
  domainActionIntentSchema,
  domainActionIntentToActionIntent,
  sendChannelSchema,
} from '../domain.ts'
import type { ExtensibleSendChannel } from '../domain.ts'
import {
  creationSnapshot,
  evaluateRedLines,
  normalizeAudience,
  normalizeKnowledge,
  normalizeProvenance,
  normalizeRedLines,
  normalizeWarnings,
  parseOp,
  parseOutboundTarget,
  deriveActionOp,
  requireResendIndex,
  requireRevision,
  requireText,
  validTime,
} from './intent-policy.ts'
import {
  OutboundError,
  type AppliedRuleSnapshot,
  type ChannelRecord,
  type OutboundIntentRecord,
  type SaveDraftIntentInput,
  type StopState,
} from './intent-types.ts'

export function hasV2SchemaDb(db: DatabaseSync): boolean {
  const hasEcho = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_echo_registry'").get(),
  )
  if (!hasEcho) return false
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_breaker_v2'").get(),
  )
}

export function hasV3SchemaDb(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channels'").get()
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_dials'").get()
    && db.prepare("SELECT 1 FROM pragma_table_info('personal_outbound_intents') WHERE name='visible_at'").get(),
  )
}

export function hasAppliedRulesColumnDb(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('personal_outbound_intents') WHERE name='applied_rules_json'").get(),
  )
}

export function normalizeAppliedRules(
  items: readonly AppliedRuleSnapshot[] | undefined,
): AppliedRuleSnapshot[] | undefined {
  if (items === undefined) return undefined
  const seen = new Set<string>()
  const out: AppliedRuleSnapshot[] = []
  for (const item of items) {
    if (!item || typeof item.ruleId !== 'string') continue
    const ruleId = item.ruleId.trim()
    if (!ruleId || seen.has(ruleId)) continue
    seen.add(ruleId)
    out.push({
      ruleId,
      ruleText: typeof item.ruleText === 'string' ? item.ruleText.trim() : '',
      scopeKey: typeof item.scopeKey === 'string' && item.scopeKey.trim() ? item.scopeKey.trim() : 'owner',
      ...(typeof item.sourceKind === 'string' && item.sourceKind.trim() ? { sourceKind: item.sourceKind.trim() } : {}),
      ...(typeof item.statusAtGeneration === 'string' && item.statusAtGeneration.trim()
        ? { statusAtGeneration: item.statusAtGeneration.trim() }
        : {}),
      ...(typeof item.ruleRevision === 'number' && Number.isFinite(item.ruleRevision)
        ? { ruleRevision: Math.trunc(item.ruleRevision) }
        : {}),
      ...(item.provenance === 'explicit_generation' || item.provenance === 'scope_at_creation'
        ? { provenance: item.provenance }
        : {}),
      ...(typeof item.verifiedEffective === 'boolean' ? { verifiedEffective: item.verifiedEffective } : {}),
    })
  }
  return out
}

export function listChannelsDb(db: DatabaseSync): ChannelRecord[] {
  if (!hasV3SchemaDb(db)) return []
  const rows = db.prepare('SELECT * FROM channels ORDER BY channel_id ASC').all()
  return rows.map(row => ({
    channelId: String(row.channel_id) as ExtensibleSendChannel,
    packId: String(row.pack_id),
    kind: String(row.kind),
    displayName: String(row.display_name),
    requiresRedlineCheck: Number(row.requires_redline_check) === 1,
    createdAt: String(row.created_at),
  }))
}

export function getChannelDb(db: DatabaseSync, channelId: string): ChannelRecord | null {
  if (!hasV3SchemaDb(db)) return null
  const row = db.prepare('SELECT * FROM channels WHERE channel_id = ?').get(channelId)
  if (!row) return null
  return {
    channelId: String(row.channel_id) as ExtensibleSendChannel,
    packId: String(row.pack_id),
    kind: String(row.kind),
    displayName: String(row.display_name),
    requiresRedlineCheck: Number(row.requires_redline_check) === 1,
    createdAt: String(row.created_at),
  }
}

export function registerChannelDb(
  db: DatabaseSync,
  input: {
    channelId: string
    packId: string
    kind: string
    displayName: string
    requiresRedlineCheck?: boolean
  },
): ChannelRecord {
  if (!hasV3SchemaDb(db)) {
    throw new OutboundError(409, 'invalid_state', 'Channel registry requires migration 035-policy-and-channels')
  }
  const parsedId = sendChannelSchema.safeParse(input.channelId)
  if (!parsedId.success) {
    throw new OutboundError(400, 'invalid_state', `Invalid channelId '${input.channelId}'`)
  }
  const channelId = parsedId.data
  const packId = requireText(input.packId, 'packId')
  const kind = requireText(input.kind, 'kind')
  const displayName = requireText(input.displayName, 'displayName')
  const reqRedline = input.requiresRedlineCheck !== false ? 1 : 0
  db.prepare(`
    INSERT INTO channels (channel_id, pack_id, kind, display_name, requires_redline_check, created_at)
    VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(channel_id) DO UPDATE SET
      pack_id = excluded.pack_id,
      kind = excluded.kind,
      display_name = excluded.display_name,
      requires_redline_check = excluded.requires_redline_check
  `).run(channelId, packId, kind, displayName, reqRedline)
  return getChannelDb(db, channelId)!
}

export function assertChannelRegisteredDb(db: DatabaseSync, channelId: string): ChannelRecord {
  const parsed = sendChannelSchema.safeParse(channelId)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', `Invalid send channel '${channelId}'`)
  }
  let found = getChannelDb(db, parsed.data)
  if (!found && (parsed.data === 'manual' || parsed.data === 'auto' || parsed.data === 'auto_risk')) {
    found = registerChannelDb(db, {
      channelId: parsed.data,
      packId: 'core',
      kind: 'im',
      displayName: parsed.data,
      requiresRedlineCheck: true,
    })
  }
  if (!found) {
    throw new OutboundError(400, 'invalid_state', `Unregistered send channel '${channelId}'`)
  }
  return found
}

export function readStopRowDb(db: DatabaseSync, owner: string): StopState {
  const row = db
    .prepare('SELECT stopped, stopped_at, reason, updated_at FROM outbound_settings WHERE owner = ?')
    .get(owner)
  if (!row) {
    return { owner, stopped: false, stoppedAt: null, reason: null, updatedAt: 0 }
  }
  return {
    owner,
    stopped: Number(row.stopped) === 1,
    stoppedAt: row.stopped_at == null ? null : Number(row.stopped_at),
    reason: row.reason == null ? null : String(row.reason),
    updatedAt: Number(row.updated_at),
  }
}

export function resolveRiskAutoSendColumnDb(db: DatabaseSync): string | null {
  const cols = db
    .prepare("SELECT name FROM pragma_table_info('outbound_settings')")
    .all() as Array<{ name?: string }>
  return cols.find(c => c.name === 'allow_risk_auto_send')?.name
    ?? cols.find(c => c.name === legacyRiskFlag)?.name
    ?? null
}

export function getAllowRiskAutoSendDb(db: DatabaseSync, owner: string): boolean {
  const normalizedOwner = requireText(owner, 'owner')
  const col = resolveRiskAutoSendColumnDb(db)
  if (!col) return false
  const row = db
    .prepare(`SELECT ${col} AS allow_flag FROM outbound_settings WHERE owner = ?`)
    .get(normalizedOwner)
  return Number(row?.allow_flag ?? 0) === 1
}

export function setAllowRiskAutoSendDb(
  db: DatabaseSync,
  write: <T>(work: () => T) => T,
  owner: string,
  allow: boolean,
  at: number,
): { owner: string; allowRiskAutoSend: boolean; updatedAt: number } {
  const normalizedOwner = requireText(owner, 'owner')
  const timestamp = validTime(at)
  const allowFlag = allow ? 1 : 0
  const col = resolveRiskAutoSendColumnDb(db)
  return write(() => {
    if (col) {
      db.prepare(`
        INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at, ${col})
        VALUES (?, 0, NULL, NULL, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET
          ${col} = excluded.${col},
          updated_at = excluded.updated_at
      `).run(normalizedOwner, timestamp, allowFlag)
    }
    return {
      owner: normalizedOwner,
      allowRiskAutoSend: allow,
      updatedAt: timestamp,
    }
  })
}

export interface OutboundRuntimeConfigRecord {
  readonly owner: string
  readonly mode: 'observe' | 'live'
  readonly liveWrites: boolean
  readonly allowRiskAutoSend: boolean
  readonly maxConsecutiveAutoSends: number
  readonly maxConsecutiveFailures: number
  readonly breakerCooldownMs: number
  readonly updatedAt: number
}

export interface UpdateOutboundRuntimeConfigInput {
  readonly mode?: 'observe' | 'live'
  readonly liveWrites?: boolean
  readonly allowRiskAutoSend?: boolean
  readonly maxConsecutiveAutoSends?: number
  readonly maxConsecutiveFailures?: number
  readonly breakerCooldownMs?: number
}

export interface OutboundRuntimeDefaults {
  /** Used only while the owner has not chosen a mode. */
  readonly defaultLiveWrites?: boolean
  /** This process was started with an explicit `--observe-only`: no saved choice can turn sending on. */
  readonly observeLocked?: boolean
  readonly maxConsecutiveAutoSends?: number
  readonly maxConsecutiveFailures?: number
  readonly breakerCooldownMs?: number
}

function hasRuntimeConfigTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_runtime_config'").get())
}

export function getOutboundRuntimeConfigDb(
  db: DatabaseSync,
  owner: string,
  defaults: OutboundRuntimeDefaults = {},
): OutboundRuntimeConfigRecord {
  const saved = readSavedRuntimeConfig(db, owner, defaults)
  return defaults.observeLocked ? { ...saved, mode: 'observe', liveWrites: false } : saved
}

function readSavedRuntimeConfig(
  db: DatabaseSync,
  owner: string,
  defaults: OutboundRuntimeDefaults,
): OutboundRuntimeConfigRecord {
  const normalizedOwner = requireText(owner, 'owner')
  const legacyRisk = getAllowRiskAutoSendDb(db, normalizedOwner)
  const fallbackLive = defaults.defaultLiveWrites ?? true
  const fallbackAuto = defaults.maxConsecutiveAutoSends ?? 2
  const fallbackFail = defaults.maxConsecutiveFailures ?? 3
  const fallbackCool = defaults.breakerCooldownMs ?? 1_800_000

  if (!hasRuntimeConfigTable(db)) {
    return {
      owner: normalizedOwner,
      mode: fallbackLive ? 'live' : 'observe',
      liveWrites: fallbackLive,
      allowRiskAutoSend: legacyRisk,
      maxConsecutiveAutoSends: fallbackAuto,
      maxConsecutiveFailures: fallbackFail,
      breakerCooldownMs: fallbackCool,
      updatedAt: 0,
    }
  }
  const row = db.prepare(`
    SELECT live_writes, allow_risk_auto_send, max_consecutive_auto_sends,
           max_consecutive_failures, breaker_cooldown_ms, updated_at_ms
    FROM outbound_runtime_config
    WHERE owner = ?
  `).get(normalizedOwner) as Record<string, unknown> | undefined
  if (!row) {
    return {
      owner: normalizedOwner,
      mode: fallbackLive ? 'live' : 'observe',
      liveWrites: fallbackLive,
      allowRiskAutoSend: legacyRisk,
      maxConsecutiveAutoSends: fallbackAuto,
      maxConsecutiveFailures: fallbackFail,
      breakerCooldownMs: fallbackCool,
      updatedAt: 0,
    }
  }
  const liveWrites = Number(row.live_writes) === 1
  return {
    owner: normalizedOwner,
    mode: liveWrites ? 'live' : 'observe',
    liveWrites,
    allowRiskAutoSend: Number(row.allow_risk_auto_send) === 1 || legacyRisk,
    maxConsecutiveAutoSends: Math.max(1, Number(row.max_consecutive_auto_sends ?? fallbackAuto)),
    maxConsecutiveFailures: Math.max(1, Number(row.max_consecutive_failures ?? fallbackFail)),
    breakerCooldownMs: Math.max(1_000, Number(row.breaker_cooldown_ms ?? fallbackCool)),
    updatedAt: Number(row.updated_at_ms ?? 0),
  }
}

export function setOutboundRuntimeConfigDb(
  db: DatabaseSync,
  write: <T>(work: () => T) => T,
  owner: string,
  patch: UpdateOutboundRuntimeConfigInput,
  at: number,
  defaults: OutboundRuntimeDefaults = {},
): OutboundRuntimeConfigRecord {
  const normalizedOwner = requireText(owner, 'owner')
  const timestamp = validTime(at)
  return write(() => {
    ensureUnifiedMattersReviewerSchema(db)
    const prev = readSavedRuntimeConfig(db, normalizedOwner, defaults)
    const liveWrites = patch.liveWrites !== undefined
      ? patch.liveWrites
      : patch.mode !== undefined
        ? patch.mode === 'live'
        : prev.liveWrites
    if (defaults.observeLocked && (patch.liveWrites === true || patch.mode === 'live')) {
      throw new OutboundError(409, 'invalid_state', 'Core was started with --observe-only; restart it without that flag to turn sending on')
    }
    const allowRiskAutoSend = patch.allowRiskAutoSend ?? prev.allowRiskAutoSend
    const maxConsecutiveAutoSends = patch.maxConsecutiveAutoSends ?? prev.maxConsecutiveAutoSends
    const maxConsecutiveFailures = patch.maxConsecutiveFailures ?? prev.maxConsecutiveFailures
    const breakerCooldownMs = patch.breakerCooldownMs ?? prev.breakerCooldownMs

    if (!Number.isSafeInteger(maxConsecutiveAutoSends) || maxConsecutiveAutoSends < 1) {
      throw new OutboundError(400, 'invalid_state', 'maxConsecutiveAutoSends must be >= 1')
    }
    if (!Number.isSafeInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
      throw new OutboundError(400, 'invalid_state', 'maxConsecutiveFailures must be >= 1')
    }
    if (!Number.isSafeInteger(breakerCooldownMs) || breakerCooldownMs < 1_000) {
      throw new OutboundError(400, 'invalid_state', 'breakerCooldownMs must be >= 1000')
    }

    db.prepare(`
      INSERT INTO outbound_runtime_config (
        owner, live_writes, allow_risk_auto_send, max_consecutive_auto_sends,
        max_consecutive_failures, breaker_cooldown_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        live_writes = excluded.live_writes,
        allow_risk_auto_send = excluded.allow_risk_auto_send,
        max_consecutive_auto_sends = excluded.max_consecutive_auto_sends,
        max_consecutive_failures = excluded.max_consecutive_failures,
        breaker_cooldown_ms = excluded.breaker_cooldown_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      normalizedOwner,
      liveWrites ? 1 : 0,
      allowRiskAutoSend ? 1 : 0,
      maxConsecutiveAutoSends,
      maxConsecutiveFailures,
      breakerCooldownMs,
      timestamp,
    )

    // Keep legacy `outbound_settings` risk flag synchronized for existing readers.
    const col = resolveRiskAutoSendColumnDb(db)
    if (col) {
      db.prepare(`
        INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at, ${col})
        VALUES (?, 0, NULL, NULL, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET
          ${col} = excluded.${col},
          updated_at = excluded.updated_at
      `).run(normalizedOwner, timestamp, allowRiskAutoSend ? 1 : 0)
    }

    return getOutboundRuntimeConfigDb(db, normalizedOwner, defaults)
  })
}

export function decodeIntent(data: string): OutboundIntentRecord {
  const intent = JSON.parse(data) as OutboundIntentRecord
  if (intent.appliedRules !== undefined) {
    intent.appliedRules = normalizeAppliedRules(intent.appliedRules)
  }
  if (intent.targetKind) return intent
  intent.targetKind = 'unknown'
  if ((intent.state === 'draft' || intent.state === 'approved') && !intent.redLines.some(hit => hit.code === 'first_contact')) {
    intent.redLines.push(...evaluateRedLines({ target: intent.target, targetKind: 'unknown', provenance: [] }))
    delete intent.acknowledgedRedLines
  }
  return intent
}

export function readIntentDb(db: DatabaseSync, owner: string, key: string): OutboundIntentRecord | null {
  if (hasAppliedRulesColumnDb(db)) {
    const row = db
      .prepare('SELECT data, applied_rules_json FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?')
      .get(owner, key) as { data?: string; applied_rules_json?: string } | undefined
    if (!row?.data) return null
    const decoded = decodeIntent(String(row.data))
    if (decoded.appliedRules === undefined && typeof row.applied_rules_json === 'string') {
      try {
        const parsed = JSON.parse(row.applied_rules_json) as unknown
        if (Array.isArray(parsed) && parsed.length > 0) {
          decoded.appliedRules = normalizeAppliedRules(parsed as AppliedRuleSnapshot[])
        }
      } catch { /* ignore malformed column fallback */ }
    }
    return decoded
  }
  const row = db
    .prepare('SELECT data FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?')
    .get(owner, key)
  return row ? decodeIntent(String(row.data)) : null
}

export function persistIntentUpdateDb(db: DatabaseSync, record: OutboundIntentRecord): OutboundIntentRecord {
  const normalizedRecord: OutboundIntentRecord = record.appliedRules !== undefined
    ? { ...record, appliedRules: normalizeAppliedRules(record.appliedRules) }
    : record
  const data = JSON.stringify(normalizedRecord)
  const hasAppliedCol = hasAppliedRulesColumnDb(db)
  const appliedRulesJson = JSON.stringify(normalizedRecord.appliedRules ?? [])
  if (hasV3SchemaDb(db) && hasAppliedCol) {
    db.prepare(`
      UPDATE personal_outbound_intents
      SET state = ?, approved_at = ?, submitted_at = ?, resolved_at = ?, updated_at = ?, draft_revision = ?, data = ?,
          run_id = ?, visible_at = ?, expired = ?, rejected_explicit = ?, original_body = ?,
          kb_page_shas_json = ?, claim_revisions_json = ?, action_intent_json = ?, applied_rules_json = ?
      WHERE owner = ? AND idempotency_key = ?
    `).run(
      normalizedRecord.state,
      normalizedRecord.approvedAt,
      normalizedRecord.submittedAt,
      normalizedRecord.resolvedAt,
      normalizedRecord.updatedAt,
      normalizedRecord.draftRevision,
      data,
      normalizedRecord.runId ?? null,
      normalizedRecord.visibleAt ?? null,
      normalizedRecord.expired ? 1 : 0,
      normalizedRecord.rejectedExplicit ? 1 : 0,
      normalizedRecord.originalBody ?? null,
      normalizedRecord.kbPageShas ? JSON.stringify(normalizedRecord.kbPageShas) : null,
      normalizedRecord.claimRevisions ? JSON.stringify(normalizedRecord.claimRevisions) : null,
      normalizedRecord.actionIntent ? JSON.stringify(normalizedRecord.actionIntent) : null,
      appliedRulesJson,
      normalizedRecord.owner,
      normalizedRecord.idempotencyKey,
    )
  } else if (hasV3SchemaDb(db)) {
    db.prepare(`
      UPDATE personal_outbound_intents
      SET state = ?, approved_at = ?, submitted_at = ?, resolved_at = ?, updated_at = ?, draft_revision = ?, data = ?,
          run_id = ?, visible_at = ?, expired = ?, rejected_explicit = ?, original_body = ?,
          kb_page_shas_json = ?, claim_revisions_json = ?, action_intent_json = ?
      WHERE owner = ? AND idempotency_key = ?
    `).run(
      normalizedRecord.state,
      normalizedRecord.approvedAt,
      normalizedRecord.submittedAt,
      normalizedRecord.resolvedAt,
      normalizedRecord.updatedAt,
      normalizedRecord.draftRevision,
      data,
      normalizedRecord.runId ?? null,
      normalizedRecord.visibleAt ?? null,
      normalizedRecord.expired ? 1 : 0,
      normalizedRecord.rejectedExplicit ? 1 : 0,
      normalizedRecord.originalBody ?? null,
      normalizedRecord.kbPageShas ? JSON.stringify(normalizedRecord.kbPageShas) : null,
      normalizedRecord.claimRevisions ? JSON.stringify(normalizedRecord.claimRevisions) : null,
      normalizedRecord.actionIntent ? JSON.stringify(normalizedRecord.actionIntent) : null,
      normalizedRecord.owner,
      normalizedRecord.idempotencyKey,
    )
  } else if (hasAppliedCol) {
    db.prepare(`
      UPDATE personal_outbound_intents
      SET state = ?, approved_at = ?, submitted_at = ?, resolved_at = ?, updated_at = ?, draft_revision = ?, data = ?, applied_rules_json = ?
      WHERE owner = ? AND idempotency_key = ?
    `).run(
      normalizedRecord.state,
      normalizedRecord.approvedAt,
      normalizedRecord.submittedAt,
      normalizedRecord.resolvedAt,
      normalizedRecord.updatedAt,
      normalizedRecord.draftRevision,
      data,
      appliedRulesJson,
      normalizedRecord.owner,
      normalizedRecord.idempotencyKey,
    )
  } else {
    db.prepare(`
      UPDATE personal_outbound_intents
      SET state = ?, approved_at = ?, submitted_at = ?, resolved_at = ?, updated_at = ?, draft_revision = ?, data = ?
      WHERE owner = ? AND idempotency_key = ?
    `).run(
      normalizedRecord.state,
      normalizedRecord.approvedAt,
      normalizedRecord.submittedAt,
      normalizedRecord.resolvedAt,
      normalizedRecord.updatedAt,
      normalizedRecord.draftRevision,
      data,
      normalizedRecord.owner,
      normalizedRecord.idempotencyKey,
    )
  }
  return JSON.parse(data) as OutboundIntentRecord
}

export function insertDraftInTxDb(db: DatabaseSync, input: SaveDraftIntentInput, at: number): OutboundIntentRecord {
  const owner = requireText(input.owner, 'owner')
  const idempotencyKey = requireText(input.idempotencyKey, 'idempotencyKey')
  const draftId = input.draftId === undefined ? undefined : requireText(input.draftId, 'draftId')
  const v3 = hasV3SchemaDb(db)
  if (v3 && input.sendChannel !== undefined) {
    assertChannelRegisteredDb(db, input.sendChannel)
  }
  const parsedDomainIntent = input.domainIntent !== undefined
    ? domainActionIntentSchema.parse(input.domainIntent)
    : undefined
  const parsedActionIntent = input.actionIntent !== undefined
    ? actionIntentSchema.parse(input.actionIntent)
    : (parsedDomainIntent !== undefined ? domainActionIntentToActionIntent(parsedDomainIntent) : undefined)
  if (v3 && parsedActionIntent !== undefined) {
    assertChannelRegisteredDb(db, parsedActionIntent.channel)
  }
  if (input.op.kind === 'action' && (!parsedActionIntent || parsedActionIntent.channel !== input.sendChannel
      || !isDeepStrictEqual(deriveActionOp(parsedActionIntent), input.op))) {
    throw new OutboundError(400, 'invalid_state', 'Action descriptor does not match its writer intent')
  }
  const candidate: OutboundIntentRecord = {
    owner,
    idempotencyKey,
    project: requireText(input.project, 'project'),
    sourceRef: requireText(input.sourceRef, 'sourceRef'),
    ...(draftId !== undefined ? { draftId } : {}),
    draftRevision: requireRevision(input.draftRevision),
    resendIndex: requireResendIndex(input.resendIndex),
    target: parseOutboundTarget(input.target, input.op),
    targetKind: input.targetKind,
    op: parseOp(input.op),
    knowledgeRevisions: normalizeKnowledge(input.knowledgeRevisions),
    audience: normalizeAudience(input.audience),
    grantVersion: requireText(input.grantVersion, 'grantVersion'),
    provenance: normalizeProvenance(input.provenance),
    redLines: normalizeRedLines(input.redLines),
    audienceWarnings: normalizeWarnings(input.audienceWarnings),
    ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
    ...(input.contextScopeKey !== undefined ? { contextScopeKey: requireText(input.contextScopeKey, 'contextScopeKey') } : {}),
    ...(input.contextRev !== undefined ? { contextRev: input.contextRev } : {}),
    ...(input.contactRef !== undefined ? { contactRef: requireText(input.contactRef, 'contactRef') } : {}),
    ...(input.category !== undefined ? { category: requireText(input.category, 'category') } : {}),
    ...(input.autonomy !== undefined ? { autonomy: input.autonomy } : {}),
    ...(input.sourceAuto ? { sourceAuto: input.sourceAuto } : {}),
    ...(input.sourceReply && { sourceReply: input.sourceReply }),
    ...(input.sendChannel !== undefined ? { sendChannel: input.sendChannel } : {}),
    ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
    ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: [...new Set(input.memoryTrustTags)].sort() } : {}),
    ...(input.effectiveText !== undefined ? { effectiveText: input.effectiveText } : {}),
    ...(input.jitterMs !== undefined ? { jitterMs: input.jitterMs } : {}),
    ...(input.banRiskWarning !== undefined ? { banRiskWarning: input.banRiskWarning } : {}),
    ...(input.runId !== undefined ? { runId: requireText(input.runId, 'runId') } : {}),
    ...(input.visibleAt !== undefined ? { visibleAt: input.visibleAt } : {}),
    ...(input.expired !== undefined ? { expired: input.expired } : {}),
    ...(input.rejectedExplicit !== undefined ? { rejectedExplicit: input.rejectedExplicit } : {}),
    ...(input.originalBody !== undefined ? { originalBody: input.originalBody } : {}),
    ...(input.kbPageShas !== undefined
      ? { kbPageShas: Array.isArray(input.kbPageShas) ? [...input.kbPageShas] : { ...(input.kbPageShas as Record<string, string>) } }
      : {}),
    ...(input.claimRevisions !== undefined
      ? { claimRevisions: Array.isArray(input.claimRevisions) ? [...input.claimRevisions] : { ...(input.claimRevisions as Record<string, string>) } }
      : {}),
    ...(parsedActionIntent !== undefined ? { actionIntent: parsedActionIntent } : {}),
    ...(parsedDomainIntent !== undefined ? { domainIntent: parsedDomainIntent } : {}),
    ...(input.appliedRules !== undefined ? { appliedRules: normalizeAppliedRules(input.appliedRules) } : {}),
    ...(input.matterId !== undefined ? { matterId: input.matterId } : {}),
    ...(input.drafterContextId !== undefined ? { drafterContextId: input.drafterContextId } : {}),
    ...(input.scopedFacts !== undefined ? { scopedFacts: [...input.scopedFacts] } : {}),
    ...(input.reviewEvidence !== undefined ? { reviewEvidence: [...input.reviewEvidence] } : {}),
    state: 'draft',
    createdAt: at,
    approvedAt: null,
    submittedAt: null,
    resolvedAt: null,
    updatedAt: at,
  }
  const existing = readIntentDb(db, owner, idempotencyKey)
  if (existing) {
    if (!isDeepStrictEqual(creationSnapshot(existing), creationSnapshot(candidate))) {
      throw new OutboundError(409, 'conflict', 'Idempotency key already used with a different payload')
    }
    return existing
  }
  const data = JSON.stringify(candidate)
  const hasAppliedCol = hasAppliedRulesColumnDb(db)
  if (v3 && hasAppliedCol) {
    db.prepare(`
      INSERT INTO personal_outbound_intents(
        owner, idempotency_key, project, source_ref, draft_id, draft_revision,
        target, state, approved_at, submitted_at, resolved_at, updated_at, data,
        run_id, visible_at, expired, rejected_explicit, original_body,
        kb_page_shas_json, claim_revisions_json, action_intent_json, applied_rules_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      candidate.owner,
      candidate.idempotencyKey,
      candidate.project,
      candidate.sourceRef,
      candidate.draftId ?? null,
      candidate.draftRevision,
      candidate.target,
      candidate.state,
      candidate.approvedAt,
      candidate.submittedAt,
      candidate.resolvedAt,
      candidate.updatedAt,
      data,
      candidate.runId ?? null,
      candidate.visibleAt ?? null,
      candidate.expired ? 1 : 0,
      candidate.rejectedExplicit ? 1 : 0,
      candidate.originalBody ?? null,
      candidate.kbPageShas ? JSON.stringify(candidate.kbPageShas) : null,
      candidate.claimRevisions ? JSON.stringify(candidate.claimRevisions) : null,
      candidate.actionIntent ? JSON.stringify(candidate.actionIntent) : null,
      JSON.stringify(candidate.appliedRules ?? []),
    )
  } else if (v3) {
    db.prepare(`
      INSERT INTO personal_outbound_intents(
        owner, idempotency_key, project, source_ref, draft_id, draft_revision,
        target, state, approved_at, submitted_at, resolved_at, updated_at, data,
        run_id, visible_at, expired, rejected_explicit, original_body,
        kb_page_shas_json, claim_revisions_json, action_intent_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      candidate.owner,
      candidate.idempotencyKey,
      candidate.project,
      candidate.sourceRef,
      candidate.draftId ?? null,
      candidate.draftRevision,
      candidate.target,
      candidate.state,
      candidate.approvedAt,
      candidate.submittedAt,
      candidate.resolvedAt,
      candidate.updatedAt,
      data,
      candidate.runId ?? null,
      candidate.visibleAt ?? null,
      candidate.expired ? 1 : 0,
      candidate.rejectedExplicit ? 1 : 0,
      candidate.originalBody ?? null,
      candidate.kbPageShas ? JSON.stringify(candidate.kbPageShas) : null,
      candidate.claimRevisions ? JSON.stringify(candidate.claimRevisions) : null,
      candidate.actionIntent ? JSON.stringify(candidate.actionIntent) : null,
    )
  } else {
    db.prepare(`
      INSERT INTO personal_outbound_intents(
        owner, idempotency_key, project, source_ref, draft_id, draft_revision,
        target, state, approved_at, submitted_at, resolved_at, updated_at, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      candidate.owner,
      candidate.idempotencyKey,
      candidate.project,
      candidate.sourceRef,
      candidate.draftId ?? null,
      candidate.draftRevision,
      candidate.target,
      candidate.state,
      candidate.approvedAt,
      candidate.submittedAt,
      candidate.resolvedAt,
      candidate.updatedAt,
      data,
    )
  }
  return JSON.parse(data) as OutboundIntentRecord
}
