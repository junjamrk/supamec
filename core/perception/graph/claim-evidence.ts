import { ClaimsStore } from '../../knowledge/claims-store.ts'
import { mapKbClaimRowToSituationClaim, toKbSqlTrustTag } from '../storage/unified-core-codecs.ts'
import type { AudienceScope, BrainKind, ClaimPredicate, SensitivityLevel, SituationClaimRecord, TrustTag } from '../types.ts'

export interface ReconcileSituationClaimInput {
  owner: string
  brain?: BrainKind
  situationId: string | null
  subjectId: string
  predicate: ClaimPredicate
  topicKey?: string
  value: string
  cardinality?: 'single' | 'multi'
  effect?: 'changes' | 'repeats' | 'ends'
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  audienceScope: AudienceScope
  occurredAtMs: number
  recordedAtMs?: number
  sourceRef: string
  sourceQuote?: string | null
  holderId?: string | null
  confidence?: number
}

export interface ReconcileSituationClaimResult {
  action: 'ADD' | 'SUPERSEDE' | 'REINFORCE' | 'END' | 'CONTEST' | 'NOOP'
  claim: SituationClaimRecord | null
  supersededClaims: SituationClaimRecord[]
  contestedClaims: SituationClaimRecord[]
  cascadedClosedIds: string[]
  reason: string
}

export interface ExtractedNaturalClaim {
  subjectHint?: string
  predicate: ClaimPredicate
  topicKey: string
  value: string
  effect?: 'changes' | 'ends'
  quote: string
}

/**
 * Extracts structured engineering claims (decisions, SLAs, versions, owners, role handoffs, timeouts)
 * directly from natural Chinese/English chat or doc text without requiring Markdown tables.
 */
export function extractClaimsFromText(text: string): ExtractedNaturalClaim[] {
  const out: ExtractedNaturalClaim[] = []
  const clauses = text
    .split(/[\r\n|；;。！!]+/u)
    .map((s) => s.trim())
    .filter(Boolean)

  for (const clause of clauses) {
    // 1. Timeout / threshold / parameter decision ("超时设为 3s", "超时改为 8s", "timeout set to 8000ms")
    const timeoutMatch =
      /(?:超时|阈值|窗口|观察期|timeout|threshold|window|sla)[^0-9]{0,12}([0-9]+\s*(?:ms|s|秒|分钟|min|h|小时|天|d))/iu.exec(
        clause,
      )
    if (timeoutMatch) {
      const isSla = /(?:观察期|窗口|sla|灰度)/iu.test(clause)
      out.push({
        predicate: isSla ? 'policy_sla' : 'decision',
        topicKey: isSla ? 'observation_window' : 'timeout_threshold',
        value: timeoutMatch[1]!.replace(/\s+/gu, '').toLowerCase(),
        quote: clause.slice(0, 200),
      })
      continue
    }

    // 2. Module / release version supersession ("提审版本 22912", "升级到 v2.4.0", "切到 aiu-new 6.1")
    const verMatch = /(?:版本|version|切到|切换至|提审)\s*[:：]?\s*([a-z0-9_.-]*[0-9]{2,}[a-z0-9_.-]*)/iu.exec(clause)
    if (verMatch) {
      out.push({
        predicate: 'deployed_at',
        topicKey: 'target_version',
        value: verMatch[1]!.trim(),
        quote: clause.slice(0, 200),
      })
      continue
    }

    // 3. Responsibility / DRI / Handoff ("接件建档由王小明负责", "负责人改为李四", "主值班: 张三")
    const ownerMatch =
      /(?:负责人|主责|主值班|交接给|接件建档(?:由|归)|dri|owner)\s*(?:是|为|改为|变成|[:：])?\s*([A-Za-z0-9_.-]+|[\u4e00-\u9fa5]{2,4})/iu.exec(
        clause,
      )
    if (ownerMatch) {
      out.push({
        predicate: 'owner_of',
        topicKey: 'primary_responsibility',
        value: ownerMatch[1]!.trim(),
        quote: clause.slice(0, 200),
      })
      continue
    }

    // 4. Explicit architectural / product decision ("拍板：", "结论：", "方案定为...", "决定去掉 ERD")
    const decMatch = /(?:拍板|结论|方案(?:定为|改成|调整为)|决定|达成一致)\s*[:：]?\s*(.{4,80})/iu.exec(clause)
    if (decMatch) {
      const body = decMatch[1]!.trim()
      const topicKey = inferDecisionTopicKey(body)
      out.push({
        predicate: 'decision',
        topicKey,
        value: body,
        quote: clause.slice(0, 200),
      })
    }
  }
  return out
}

function inferDecisionTopicKey(decisionBody: string): string {
  const lower = decisionBody.toLowerCase()
  if (/(?:erd|技术方案)/iu.test(lower)) return 'erd_requirement'
  if (/(?:接口|字段|schema|api|参数)/iu.test(lower)) return 'api_contract'
  if (/(?:超时|timeout|重试|retry)/iu.test(lower)) return 'timeout_threshold'
  if (/(?:单机房|多机房|华北|集群)/iu.test(lower)) return 'deployment_topology'
  if (/(?:回滚|降级|灰度|放量)/iu.test(lower)) return 'rollout_strategy'
  return 'core_plan'
}

export class ClaimEvidence {
  private readonly store: ClaimsStore

  constructor(store: ClaimsStore) {
    this.store = store
  }

  reconcile(input: ReconcileSituationClaimInput): ReconcileSituationClaimResult {
    const topic = input.topicKey?.trim().toLowerCase()
    const trustTag = input.trustTag ?? 'agent_inferred'
    const result = this.store.reconcileClaim({
      owner: input.owner, brain: input.brain ?? 'work', subjectId: input.subjectId,
      predicate: input.predicate, qualifier: topic === 'default' ? '' : topic, value: input.value.trim(),
      effect: input.effect, cardinality: input.cardinality ?? 'single', trustTag: toKbSqlTrustTag(trustTag),
      sensitivity: input.sensitivity, occurredAt: new Date(input.occurredAtMs).toISOString(),
      recordedAt: new Date(input.recordedAtMs ?? input.occurredAtMs).toISOString(),
      sourceRef: input.sourceRef, sourceQuote: input.sourceQuote, holderId: input.holderId,
      confidence: input.confidence ?? 0.85, ambientInference: trustTag !== 'owner_verified' && !(trustTag === 'third_party_untrusted' && input.holderId && input.effect !== 'ends'),
      evidenceScope: { situationId: input.situationId, audienceScope: input.audienceScope, perceptionTrustTag: trustTag },
    })
    const read = (id: string) => mapKbClaimRowToSituationClaim(this.store.getEvidenceRow(input.owner, id)!)
    return {
      action: result.action, reason: result.reason, claim: result.claim ? read(result.claim.claimId) : null,
      supersededClaims: result.supersededIds.map(read), contestedClaims: result.contestedIds.map(read),
      cascadedClosedIds: result.cascadedClosedIds,
    }
  }

  retractClaim(owner: string, claimId: string, blockDays = 30, nowMs = Date.now()): SituationClaimRecord | null {
    const row = this.store.retractClaim(owner, claimId, { readdBlockedDays: blockDays, atIso: new Date(nowMs).toISOString() })
    return row ? mapKbClaimRowToSituationClaim(this.store.getEvidenceRow(owner, claimId)!) : null
  }

  queryClaims(opts: {
    owner: string
    situationIds?: readonly string[]
    subjectId?: string
    predicate?: string
    asOfMs?: number
    validAtMs?: number
    includeContested?: boolean
  }): SituationClaimRecord[] {
    const rows = this.store.listEvidenceRows(opts.owner, opts.subjectId, opts.predicate).map(mapKbClaimRowToSituationClaim)
    return rows.filter((c) => {
      if (c.status === 'retracted') return false
      if (opts.situationIds && opts.situationIds.length > 0 && (!c.situationId || !opts.situationIds.includes(c.situationId))) {
        return false
      }
      if (opts.subjectId && c.subjectId !== opts.subjectId) return false
      if (opts.predicate && c.predicate !== opts.predicate) return false

      // Transaction time (belief audit) filter
      if (opts.asOfMs !== undefined) {
        if (c.tRecordedAt > opts.asOfMs) return false
        if (c.tExpiredAt !== null && c.tExpiredAt <= opts.asOfMs) return false
      } else if (opts.validAtMs === undefined) {
        // Current active truth
        const allowed = opts.includeContested !== false ? ['active', 'contested'] : ['active']
        if (!allowed.includes(c.status)) return false
      }

      // Real-world valid time filter
      if (opts.validAtMs !== undefined) {
        if (c.tValidFrom > opts.validAtMs) return false
        if (c.tValidTo !== null && c.tValidTo <= opts.validAtMs) return false
      }

      return true
    })
  }

}
