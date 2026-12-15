import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import type {
  policySimulateOutboundRequest,
  PolicySimulateResponse,
  policySimulateToolRequest,
} from '../api/schemas.ts'
import type { Ref, SendMode } from '../domain.ts'
import type { HarnessStore } from '../harness/store.ts'
import {
  AutoSendBreaker,
  DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS,
} from '../outbound/breaker.ts'
import { OutboundGate, type CreateDraftInput } from '../outbound/gate.ts'
import {
  evaluateRedLines,
  OutboundStore,
  type OutboundActionKind,
  type ProvenanceItem,
  type RedLineInput,
  type TargetKind,
} from '../outbound/intents.ts'
import { normalizeSendModeInput, SendModeStore } from '../outbound/send-mode.ts'
import type { CanonicalToolDescriptor, ToolRegistry, UnifiedToolPlane } from '../tools/registry.ts'
import {
  normalizeDialInitiative,
  PROMOTION_MIN_UNMODIFIED_14D,
  PROMOTION_WINDOW_MS,
  UNTRUSTED_TAINT_TAGS,
} from './gate-rules.ts'
import type { UnifiedPolicyGate } from './gate.ts'

export type PolicySimulateToolInput = z.infer<typeof policySimulateToolRequest>
export type PolicySimulateOutboundInput = z.infer<typeof policySimulateOutboundRequest>

export interface PolicySimulatorDeps {
  policyGate: UnifiedPolicyGate
  db?: DatabaseSync
  toolPlane?: ToolRegistry | UnifiedToolPlane
  harnessStore?: HarnessStore
  outboundGate?: OutboundGate
  streamSensitivity?: (stream: Ref) => 'normal' | 'l4' | 'unknown'
  defaultOwner?: string
  nowMs?: () => number
}

const SENSITIVITY_RANK: Record<'normal' | 'unknown' | 'l4', number> = { normal: 0, unknown: 1, l4: 2 }

function maxSensitivity(a: 'normal' | 'unknown' | 'l4', b: 'normal' | 'unknown' | 'l4'): 'normal' | 'unknown' | 'l4' {
  return SENSITIVITY_RANK[a] >= SENSITIVITY_RANK[b] ? a : b
}

function getToolDescriptorCompat(
  toolPlane: ToolRegistry | UnifiedToolPlane | undefined,
  toolName: string,
): Partial<CanonicalToolDescriptor> | undefined {
  if (!toolPlane) return undefined
  if ('getDescriptor' in toolPlane && typeof toolPlane.getDescriptor === 'function') {
    const desc = toolPlane.getDescriptor(toolName)
    if (desc) return desc
  }
  return toolPlane.get(toolName) as Partial<CanonicalToolDescriptor> | undefined
}

function readBreakerRemainingQuota(db: DatabaseSync | undefined, owner: string, stream: string, nowMs = Date.now()): number {
  const max = DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS
  if (!db) return max
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_breaker_v2'").get()) {
      const row = db.prepare('SELECT consecutive_auto_sends, locked_until FROM outbound_breaker_v2 WHERE owner = ? AND stream = ?')
        .get(owner, stream) as { consecutive_auto_sends?: number; locked_until?: number | null } | undefined
      if (row) {
        if (row.locked_until != null && row.locked_until > nowMs) return 0
        return Math.max(0, max - Number(row.consecutive_auto_sends ?? 0))
      }
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_breaker'").get()) {
      const row = db.prepare('SELECT consecutive_auto, tripped_at FROM outbound_breaker WHERE owner = ?')
        .get(owner) as { consecutive_auto?: number; tripped_at?: number | null } | undefined
      if (row) {
        if (row.tripped_at != null) return 0
        return Math.max(0, max - Number(row.consecutive_auto ?? 0))
      }
    }
  } catch {
    return max
  }
  return max
}

function readPromotionProgress(db: DatabaseSync | undefined, owner: string, scopeKey: string, nowMs: number): number {
  if (!db) return 0
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_signals'").get()) return 0
    const cutoffIso = new Date(nowMs - PROMOTION_WINDOW_MS).toISOString()
    const row = db.prepare(`
      SELECT COUNT(*) AS count FROM learning_signals
      WHERE owner = ? AND scope_key = ? AND kind = 'draft_approved_unmodified' AND created_at >= ?
    `).get(owner, scopeKey, cutoffIso) as { count?: number } | undefined
    return Number(Math.min(1, Number(row?.count ?? 0) / PROMOTION_MIN_UNMODIFIED_14D).toFixed(4))
  } catch {
    return 0
  }
}

export function simulateToolPolicy(
  deps: PolicySimulatorDeps,
  req: PolicySimulateToolInput & { owner?: string },
): Extract<PolicySimulateResponse, { mode: 'tool' }> {
  const owner = req.owner ?? deps.defaultOwner ?? 'owner'
  const toolName = (req.toolName ?? req.tool_name)!
  const args = req.args ?? {}
  const desc = getToolDescriptorCompat(deps.toolPlane, toolName)
  const specId = req.agentSpecId ?? req.agent_spec_id
  const spec = specId && deps.harnessStore ? deps.harnessStore.getAgentSpec(specId) : null

  const requestedSensitivity = req.sensitivity ?? 'normal'
  let effectiveSensitivity = desc?.sensitivityCeiling
    ? maxSensitivity(requestedSensitivity, desc.sensitivityCeiling)
    : requestedSensitivity

  const matchedRules: string[] = []
  let agentDeniedReason: string | null = null
  if (spec) {
    const specSens = spec.maxSensitivity
    effectiveSensitivity = maxSensitivity(effectiveSensitivity, specSens)
    if (spec.toolsDeny?.includes(toolName)) {
      agentDeniedReason = `agent_spec_tools_deny:${spec.specId}`
      matchedRules.push(`agent_spec:${spec.specId}:toolsDeny:${toolName}`)
    } else if (spec.tools.length > 0 && !spec.tools.includes('*') && !spec.tools.includes(toolName)) {
      agentDeniedReason = `agent_spec_tools_not_allowlisted:${spec.specId}`
      matchedRules.push(`agent_spec:${spec.specId}:tools_allowlist`)
    }
    if (SENSITIVITY_RANK[requestedSensitivity] > SENSITIVITY_RANK[specSens]) {
      agentDeniedReason = `sensitivity_exceeds_agent_ceiling:${specSens}`
      matchedRules.push(`agent_spec:${spec.specId}:maxSensitivity=${specSens}`)
    }
  }

  const taintTags = Array.isArray(args.taintTags)
    ? (args.taintTags as unknown[]).map(String)
    : desc?.source && desc.source !== 'core' && desc.source.startsWith('mcp:')
      ? ['external_untrusted']
      : []

  const scopeChain = specId ? [`agent:${specId}`, 'owner'] : ['owner']
  const dials = deps.policyGate.resolveDials(owner, scopeChain)
  const targetUrl = typeof args.targetUrl === 'string' ? args.targetUrl : typeof args.url === 'string' ? args.url : undefined
  const cwd = typeof args.cwd === 'string' ? args.cwd : typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined
  const verdict = deps.policyGate.evaluateToolCall({
    owner,
    tool: toolName,
    args,
    toolKind: desc?.readOnly ? 'read_only' : undefined,
    category: desc?.category,
    connector: desc?.connector,
    cwd,
    targetUrl,
    taintTags,
    scopeChain,
    autoReview: dials.initiative.value >= 3,
  })

  for (const r of verdict.matchedRules) {
    matchedRules.push(`${r.scopeLevel}:${r.targetPattern}=${r.effect}`)
  }

  let egressDeniedByAgent = false
  if (targetUrl && spec?.egress?.allowedDomains) {
    try {
      const host = new URL(targetUrl).hostname.toLowerCase()
      if (spec.egress.allowedDomains.length === 0 || !spec.egress.allowedDomains.some(d => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))) {
        egressDeniedByAgent = true
      }
    } catch {
      egressDeniedByAgent = true
    }
  }
  const egressAllowed = verdict.reason !== 'blocked_target_url' && !egressDeniedByAgent
  const taintRisk = verdict.taintNarrowed || taintTags.some((t: string) => UNTRUSTED_TAINT_TAGS.has(t.toLowerCase()))
  const approvalGranted = req.approvalGranted ?? req.approval_granted ?? false

  if (agentDeniedReason) {
    return { mode: 'tool', decision: 'deny', reason: agentDeniedReason, matchedRules, taintRisk, effectiveSensitivity, egressAllowed }
  }

  let decision: 'allow' | 'require_approval' | 'deny' = verdict.decision === 'always_allow' ? 'allow' : verdict.decision
  let reason = verdict.reason

  if (verdict.matchedRules.length === 0 && desc?.defaultPolicy === 'deny' && verdict.decision === 'require_approval') {
    decision = 'deny'
    reason = 'descriptor_default_deny'
    matchedRules.push(`descriptor:${toolName}=deny`)
  } else if (verdict.matchedRules.length === 0 && desc?.defaultPolicy === 'require_approval' && verdict.decision !== 'deny' && !approvalGranted) {
    decision = 'require_approval'
    reason = 'descriptor_default_require_approval'
    matchedRules.push(`descriptor:${toolName}=require_approval`)
  } else if (verdict.matchedRules.length === 0 && desc?.defaultPolicy === 'always_allow' && verdict.decision === 'require_approval' && verdict.reason === 'default_require_approval') {
    decision = 'allow'
    reason = 'descriptor_default_always_allow'
    matchedRules.push(`descriptor:${toolName}=always_allow`)
  } else if (decision === 'require_approval' && approvalGranted && verdict.redLines.length === 0) {
    decision = 'allow'
    reason = `approval_granted(${verdict.reason})`
  }

  if (matchedRules.length === 0) matchedRules.push(`fallback:${reason}`)
  return { mode: 'tool', decision, reason, matchedRules, taintRisk, effectiveSensitivity, egressAllowed }
}

function toTargetKind(raw?: string): TargetKind {
  if (raw === 'dm' || raw === 'group' || raw === 'topic' || raw === 'agent') return raw
  return 'unknown'
}

function toActionKind(raw?: string): OutboundActionKind {
  if (raw === 'business_write' || raw === 'git_push_or_mr') return raw
  return 'message'
}

function hasTable(db: DatabaseSync | undefined, tableName: string): boolean {
  if (!db) return false
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName))
  } catch {
    return false
  }
}

function resolveTargetSensitivity(
  deps: PolicySimulatorDeps,
  dials: ReturnType<UnifiedPolicyGate['resolveDials']>,
  owner: string,
  targetRef: Ref,
): 'normal' | 'l4' | 'unknown' {
  if (deps.streamSensitivity) return deps.streamSensitivity(targetRef)
  const extraSens = dials.extra?.sensitivity?.value ?? dials.extra?.contactSensitivity?.value
  if (extraSens === 'normal' || extraSens === 'l4' || extraSens === 'unknown') return extraSens
  if (hasTable(deps.db, 'observe_decisions')) {
    try {
      const row = deps.db!.prepare(
        'SELECT sensitivity FROM observe_decisions WHERE owner = ? AND stream = ? ORDER BY rowid DESC LIMIT 1',
      ).get(owner, targetRef) as { sensitivity?: string } | undefined
      if (row?.sensitivity === 'normal' || row?.sensitivity === 'l4' || row?.sensitivity === 'unknown') {
        return row.sensitivity
      }
    } catch {
      // ignore
    }
  }
  const sensitivity = ClaimsStore.openExisting(deps.db)?.sourceSensitivity(owner, targetRef)
  if (sensitivity === 'normal' || sensitivity === 'l4') return sensitivity
  return 'unknown'
}

function resolveOwnerHistory(
  deps: PolicySimulatorDeps,
  dials: ReturnType<UnifiedPolicyGate['resolveDials']>,
  owner: string,
  targetRef: Ref,
): { ownerHasSentToTarget: boolean; ownerHasPostedInTarget: boolean } {
  const explicitSent = dials.extra?.ownerHasSentToTarget?.value
  const explicitPosted = dials.extra?.ownerHasPostedInTarget?.value
  let hasSent = typeof explicitSent === 'boolean' ? explicitSent : false
  let hasPosted = typeof explicitPosted === 'boolean' ? explicitPosted : false
  if (!hasSent && hasTable(deps.db, 'personal_outbound_intents')) {
    try {
      const row = deps.db!.prepare(
        "SELECT 1 FROM personal_outbound_intents WHERE owner = ? AND target = ? AND state = 'confirmed' LIMIT 1",
      ).get(owner, targetRef)
      if (row) { hasSent = true; hasPosted = true }
    } catch {
      // ignore
    }
  }
  if ((!hasSent || !hasPosted) && hasTable(deps.db, 'events')) {
    try {
      const row = deps.db!.prepare('SELECT 1 FROM events WHERE stream = ? AND is_self = 1 LIMIT 1').get(targetRef)
      if (row) { hasSent = true; hasPosted = true }
    } catch {
      // ignore
    }
  }
  return { ownerHasSentToTarget: hasSent, ownerHasPostedInTarget: hasPosted }
}

function resolveDryRunGate(deps: PolicySimulatorDeps, nowMs: number): OutboundGate | null {
  if (deps.outboundGate) return deps.outboundGate
  if (
    !deps.db
    || !hasTable(deps.db, 'personal_outbound_intents')
    || (!hasTable(deps.db, 'outbound_breaker_v2') && !hasTable(deps.db, 'outbound_breaker'))
  ) {
    return null
  }
  return new OutboundGate({
    store: new OutboundStore(deps.db),
    connector: {
      write: async () => { throw new Error('dryRun_simulator_cannot_write') },
      reconcile: async () => { throw new Error('dryRun_simulator_cannot_reconcile') },
    },
    clock: { now: () => new Date(nowMs), schedule: () => () => {} },
    breaker: new AutoSendBreaker(deps.db, { nowMs: () => nowMs }),
    ...(hasTable(deps.db, 'policy_dials') ? { sendModes: new SendModeStore(deps.db) } : {}),
    policyGate: deps.policyGate,
  })
}

export function simulateOutboundPolicy(
  deps: PolicySimulatorDeps,
  req: PolicySimulateOutboundInput,
): Extract<PolicySimulateResponse, { mode: 'outbound' }> {
  const nowMs = deps.nowMs?.() ?? Date.now()
  const owner = req.owner ?? deps.defaultOwner ?? 'owner'
  const scopeKey = req.scopeKey ?? req.scope_key ?? req.stream ?? 'owner'
  const stream = req.stream ?? scopeKey
  const scopeChain = scopeKey === 'owner' ? ['owner'] : [scopeKey, 'owner']
  const dials = deps.policyGate.resolveDials(owner, scopeChain)

  const rawInitiative = req.initiativeOverride ?? req.initiative_override
  const initiativeLevel = rawInitiative !== undefined ? normalizeDialInitiative(rawInitiative) : dials.initiative.value
  const rawSendMode = req.sendModeOverride ?? req.send_mode_override
  const configuredSendMode: SendMode = rawSendMode ? normalizeSendModeInput(rawSendMode) : dials.sendMode.value

  const trustTags = req.trustTags ?? req.trust_tags ?? []
  const loophole5TrustDowngrade = trustTags.some((t: string) => UNTRUSTED_TAINT_TAGS.has(t.trim().toLowerCase()))

  const text = req.text ?? ''
  const targetRef = (stream.startsWith('ref:') ? stream : `ref:sim/default/conversation/${stream}`) as Ref
  const targetKind = toTargetKind(req.targetKind ?? req.target_kind)
  const actionKind = toActionKind(req.op)
  const rawAudience = req.audience?.trim()
  const parsedAudience = rawAudience
    ? rawAudience.split(',').map(s => s.trim()).filter(Boolean).map(s =>
        s.startsWith('ref:') ? s : `ref:sim/default/participant/${encodeURIComponent(s)}`,
      ) as Ref[]
    : undefined
  const filteredAudience = parsedAudience?.filter(r => /^ref:[^/\s]+\/[^/\s]+\/participant\/[^/\s]+$/u.test(r))
  const effectiveAudience: readonly Ref[] | undefined = filteredAudience && filteredAudience.length > 0 ? filteredAudience : undefined

  const provenanceSensitivity = resolveTargetSensitivity(deps, dials, owner, targetRef)
  const provKind = scopeKey !== stream || provenanceSensitivity === 'l4' ? 'entity' : 'conversation'
  const provenance: readonly ProvenanceItem[] = [{ kind: provKind, ref: targetRef, sensitivity: provenanceSensitivity }]
  const history = resolveOwnerHistory(deps, dials, owner, targetRef)
  const dryRunGate = resolveDryRunGate(deps, nowMs)

  const redlineInput: RedLineInput = {
    target: targetRef,
    targetKind,
    provenance,
    actionKind,
    text,
    ...(effectiveAudience ? { audience: effectiveAudience } : {}),
    ownerHasSentToTarget: history.ownerHasSentToTarget,
    ownerHasPostedInTarget: history.ownerHasPostedInTarget,
  }
  const redlineHits: string[] = evaluateRedLines(redlineInput).map((h) => h.code)
  const reasons: string[] = []
  let effectiveSendMode: SendMode = configuredSendMode

  const contactRef = scopeKey.startsWith('contact:') ? scopeKey.slice('contact:'.length) : scopeKey
  if (dryRunGate) {
    const draftPlanInput: CreateDraftInput = {
      owner,
      initiatedBy: 'owner',
      project: 'sim',
      knowledgeRevisions: [],
      grantVersion: 'v1',
      sourceRef: scopeKey,
      target: targetRef,
      targetKind,
      op: { kind: 'send', text },
      actionKind,
      provenance,
      audience: effectiveAudience ?? [],
      contactRef,
      scopeChain,
      ownerHasSentToTarget: history.ownerHasSentToTarget,
      ownerHasPostedInTarget: history.ownerHasPostedInTarget,
      ...(rawSendMode ? { requestedSendMode: configuredSendMode } : {}),
      ...(trustTags.length > 0 ? { memoryTrustTags: trustTags } : {}),
    }
    const plan = dryRunGate.evaluateDraftPlan(draftPlanInput, {
      dryRun: true,
      ...(rawInitiative !== undefined ? { initiativeOverride: initiativeLevel } : {}),
    })
    effectiveSendMode = plan.effectiveSendMode
    if (plan.downgradedReason) reasons.push(plan.downgradedReason)
  }

  const disclosureCheck = text ? deps.policyGate.checkDisclosureRules(owner, text, scopeChain) : null
  if (disclosureCheck?.blocked) {
    for (const h of disclosureCheck.hits) {
      if (h.action === 'hard_block') redlineHits.push(`disclosure:${h.label}`)
    }
  }

  const sendModePromotionProgress = readPromotionProgress(deps.db, owner, scopeKey, nowMs)
  const circuitBreakerRemainingQuota = readBreakerRemainingQuota(deps.db, owner, stream, nowMs)

  if (redlineHits.length > 0) {
    effectiveSendMode = 'default'
    if (!reasons.some(r => r.includes('red_line'))) reasons.push(`redline_hits(${redlineHits.join(',')})`)
  }
  if (initiativeLevel === 0) {
    effectiveSendMode = effectiveSendMode === 'auto-silent' || effectiveSendMode === 'auto-60s' ? 'default' : effectiveSendMode
    if (!reasons.includes('initiative=0_strict')) reasons.push('initiative=0_strict')
  }
  if (loophole5TrustDowngrade) {
    effectiveSendMode = effectiveSendMode === 'auto-silent' || effectiveSendMode === 'auto-60s' ? 'default' : effectiveSendMode
    if (!reasons.includes('loophole5_untrusted_downgrade')) reasons.push('loophole5_untrusted_downgrade')
  }
  if (configuredSendMode === 'auto-60s' && !dials.allowAuto60s.value) {
    effectiveSendMode = 'default'
    if (!reasons.includes('auto_60s_disabled')) reasons.push('allowAuto60s_disabled')
  }
  if (circuitBreakerRemainingQuota <= 0 && (effectiveSendMode === 'auto-silent' || effectiveSendMode === 'auto-60s')) {
    effectiveSendMode = 'default'
    if (!reasons.includes('stream_breaker_blocked')) reasons.push('circuit_breaker_exhausted')
  }

  const allowedWithoutApproval =
    initiativeLevel >= 1 &&
    (effectiveSendMode === 'auto-silent' || effectiveSendMode === 'auto-60s') &&
    redlineHits.length === 0 &&
    !loophole5TrustDowngrade &&
    circuitBreakerRemainingQuota > 0

  if (reasons.length === 0) {
    reasons.push(allowedWithoutApproval ? `auto_send_permitted(${effectiveSendMode})` : `manual_approval_required(${effectiveSendMode})`)
  }

  return {
    mode: 'outbound',
    initiativeLevel,
    configuredSendMode,
    effectiveSendMode,
    sendModePromotionProgress,
    redlineHits,
    loophole5TrustDowngrade,
    circuitBreakerRemainingQuota,
    allowedWithoutApproval,
    reason: reasons.join('; '),
  }
}

export function simulatePolicy(
  deps: PolicySimulatorDeps,
  req: PolicySimulateToolInput | PolicySimulateOutboundInput,
): PolicySimulateResponse {
  if (req.mode === 'tool') return simulateToolPolicy(deps, req)
  return simulateOutboundPolicy(deps, req)
}
