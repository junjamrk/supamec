import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AgentSituationContext,
  AudienceScope,
  EdgeTrustTier,
  PullContextQuery,
  SituationClaimRecord,
  SituationLoopRecord,
  SituationRecord,
  WorkflowStateKind,
} from '../types.ts'
import type { SituationGraph } from '../graph/situation-graph.ts'

const NONCE_OPEN_RE = /<<<\s*UNTRUSTED_DATA\b/giu
const NONCE_CLOSE_RE = /<<<\s*END_UNTRUSTED_DATA\b/giu

export function wrapWithCryptographicNonce(payload: string, sourceLabel: string, fixedNonce?: string): {
  nonce: string
  fenced: string
} {
  const nonce = fixedNonce && /^[a-f0-9]{32}$/iu.test(fixedNonce) ? fixedNonce : randomBytes(16).toString('hex')
  const safePayload = payload
    .replace(NONCE_OPEN_RE, '[ESCAPED_UNTRUSTED_DATA_OPEN')
    .replace(NONCE_CLOSE_RE, '[ESCAPED_UNTRUSTED_DATA_CLOSE')
  const safeSource = sourceLabel.replace(/["\r\n<>]/gu, '_')
  return {
    nonce,
    fenced: [
      `<<<UNTRUSTED_DATA nonce="${nonce}" source="${safeSource}">>>`,
      safePayload,
      `<<<END_UNTRUSTED_DATA nonce="${nonce}">>>`,
    ].join('\n'),
  }
}

export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (/[\u3400-\u9fff]/u.test(ch)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 1.1 + other / 3.8)
}

/** Owner context may correlate evidence. External drafts inherit only their own
 * audience's visible evidence, never inferred links or a foreign roster. */
export class AudienceTaintAssembler {
  private readonly db: DatabaseSync
  private readonly graph: SituationGraph

  constructor(db: DatabaseSync, graph: SituationGraph) {
    this.db = db
    this.graph = graph
  }

  assemble(query: PullContextQuery, workflowState: WorkflowStateKind): AgentSituationContext {
    const t0 = performance.now()
    const seeds: Array<{ nodeId: string; weight: number }> = []

    // 1. Seed Discovery from Stream, Artifact, Git Branch, and Focus Query
    if (query.streamId) {
      const epRows = this.db
        .prepare('SELECT episode_id, situation_id FROM situation_episodes WHERE owner = ? AND stream_id = ? ORDER BY end_ts DESC LIMIT 8')
        .all(query.owner, query.streamId) as Array<{ episode_id: string; situation_id: string | null }>
      for (const r of epRows) {
        seeds.push({ nodeId: `ep:${r.episode_id}`, weight: 1.4 })
        if (r.situation_id) seeds.push({ nodeId: `sit:${r.situation_id}`, weight: 1.6 })
      }
    }

    if (query.artifactKey) {
      seeds.push({ nodeId: `art:${query.artifactKey}`, weight: 1.8 })
    }

    if (query.gitBranch) {
      const branchArts = this.db
        .prepare('SELECT artifact_key, situation_id FROM artifacts_index WHERE owner = ? AND (artifact_key LIKE ? OR title LIKE ?)')
        .all(query.owner, `%${query.gitBranch}%`, `%${query.gitBranch}%`) as Array<{
        artifact_key: string
        situation_id: string | null
      }>
      for (const a of branchArts) {
        seeds.push({ nodeId: `art:${a.artifact_key}`, weight: 1.7 })
        if (a.situation_id) seeds.push({ nodeId: `sit:${a.situation_id}`, weight: 1.7 })
      }
    }

    const searchText = [query.focusQuery, query.gitBranch, query.artifactKey].filter(Boolean).join(' ').trim()
    if (searchText) {
      const ftsHits = this.graph.fts.search(query.owner, searchText, { limit: 12 })
      ftsHits.forEach((h, idx) => {
        seeds.push({ nodeId: h.docId, weight: 1.3 / (1 + idx * 0.25) })
      })
    }

    // 2. Multi-Hop V8 CSR Personalized PageRank Expansion
    const pprHits = seeds.length > 0 ? this.graph.ppr.runPpr(query.owner, seeds, { topK: 16 }) : []
    const candidateSitIds = new Set<string>()
    for (const s of seeds) {
      if (s.nodeId.startsWith('sit:')) candidateSitIds.add(s.nodeId.slice(4))
    }
    for (const h of pprHits) {
      if (h.nodeId.startsWith('sit:')) candidateSitIds.add(h.nodeId.slice(4))
      else if (h.nodeId.startsWith('ep:')) {
        const row = this.db
          .prepare('SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id = ?')
          .get(query.owner, h.nodeId.slice(3)) as { situation_id?: string | null } | undefined
        if (row?.situation_id) candidateSitIds.add(row.situation_id)
      }
    }

    // Fallback to most recent active situations if query had no specific anchor
    if (candidateSitIds.size === 0) {
      for (const s of this.graph.listSituations(query.owner, { lifecycles: ['active', 'blocked'], limit: 5 })) {
        candidateSitIds.add(s.situationId)
      }
    }

    const sitIdList = [...candidateSitIds]
    const rawSituations = sitIdList
      .map((id) => this.graph.getSituation(id))
      .filter((s): s is SituationRecord => s !== null && s.owner === query.owner)

    const rawClaims = this.graph.claims.queryClaims({
      owner: query.owner,
      situationIds: sitIdList.length > 0 ? sitIdList : undefined,
      asOfMs: query.asOfMs,
      validAtMs: query.validAtMs,
    })

    const rawLoops = this.graph.loops.listLoops(query.owner, {
      situationIds: sitIdList.length > 0 ? sitIdList : undefined,
      states: ['pending_me', 'waiting_other', 'answered_unverified', 'peer_claimed'],
    })

    // 3. Audience Taint & Sensitivity Gate (Early-Binding Security Trimming for `external_draft`!)
    const strippedByAudienceTaint: AgentSituationContext['strippedByAudienceTaint'] = []
    const redlineWarnings = new Set<string>()

    const roster = query.caller === 'external_draft' && query.targetAudienceScope
      ? this.findRosterForScope(query.owner, query.targetAudienceScope) : undefined
    const members = query.targetAudienceMembers
    const audienceMismatch = Boolean(query.hasExternalTenantMembers || roster?.blocked ||
      (members && (!members.length || !roster || members.some(m => !roster.members.has(m)))))
    const isAllowedForAudience = (sourceScope: AudienceScope, sensitivity: string, refLabel: string): boolean => {
      if (query.caller === 'owner') return true
      const privateSource = sensitivity !== 'normal' || sourceScope === 'local_private'
      if (!privateSource && sourceScope === query.targetAudienceScope && !audienceMismatch) return true
      strippedByAudienceTaint.push({
        ref: refLabel, sourceAudienceScope: sourceScope,
        reason: privateSource ? '来源敏感或私密，禁止对外部会话披露' : '缺少同一受众的直接授权',
      })
      redlineWarnings.add(privateSource ? 'l4_disclosure_blocked'
        : query.hasExternalTenantMembers ? 'external_tenant_audience' : 'cross_audience_soft_edge')
      return false
    }

    const activeClaims = rawClaims.filter((c) =>
      isAllowedForAudience(c.audienceScope, c.sensitivity, `claim:${c.claimId}`),
    )
    const openLoops = rawLoops.filter((l) =>
      isAllowedForAudience(l.audienceScope, l.sensitivity ?? 'unknown', `loop:${l.loopId}`),
    ).map(loop => {
      if (query.caller === 'owner') return loop
      const { accountId: _account, grantVersion: _grant, ...visible } = loop
      return { ...visible, dedupeKey: visible.loopId }
    })

    // Filter situation narratives for external_draft so private episode lines inside `synthesizedContext` never leak!
    const matchedSituations: SituationRecord[] = []
    for (const sit of rawSituations) {
      if (query.caller === 'owner') {
        matchedSituations.push(sit)
        continue
      }
      const allowedEps = this.graph
        .listEpisodesForSituation(sit.situationId)
        .filter((ep) => ep.owner === query.owner && isAllowedForAudience(ep.audienceScope, ep.sensitivity, `ep:${ep.episodeId}`))
      if (allowedEps.length > 0) {
        matchedSituations.push({
          ...sit,
          title: allowedEps[0]!.cleanDigest.slice(0, 120),
          primaryDriId: null, bottleneckActorId: null, projectKey: null,
          synthesizedContext: allowedEps.map((e) => e.cleanDigest).join('\n→ '),
        })
      }
    }

    // 4. Detect Active Conflicts & Cross-Channel Contradictions
    const conflictsMap = new Map<string, SituationClaimRecord[]>()
    for (const c of activeClaims) {
      const key = `${c.situationId ?? ''}|${c.subjectId}|${c.predicate}|${c.topicKey}`
      const arr = conflictsMap.get(key) ?? []
      arr.push(c)
      conflictsMap.set(key, arr)
    }
    const conflicts: AgentSituationContext['conflicts'] = []
    for (const group of conflictsMap.values()) {
      const distinctVals = new Set(group.map((g) => g.value.toLowerCase()))
      if (group.length > 1 && distinctVals.size > 1) {
        const sample = group[0]!
        conflicts.push({
          situationId: sample.situationId,
          subjectId: sample.subjectId,
          predicate: sample.predicate,
          topicKey: sample.topicKey,
          claims: group,
          crossChannelDrift: new Set(group.map((g) => g.audienceScope)).size > 1,
        })
      }
    }

    // 5. Related Artifacts with Edge Trust & Rationale
    const relatedArtifacts: AgentSituationContext['relatedArtifacts'] = []
    const seenArts = new Set<string>()
    for (const sit of matchedSituations) {
      for (const edge of this.graph.listEdgesForNode(query.owner, `sit:${sit.situationId}`)) {
        const other = edge.srcNode.startsWith('art:') ? edge.srcNode : edge.dstNode.startsWith('art:') ? edge.dstNode : null
        if (!other) continue
        const artKey = other.slice(4)
        if (seenArts.has(artKey)) continue
        if (!isAllowedForAudience(edge.sourceAudienceScope, edge.sensitivity, other)) {
          continue
        }
        const artRow = this.db
          .prepare('SELECT artifact_kind, title, state, audience_scope, sensitivity FROM artifacts_index WHERE owner=? AND artifact_key=?')
          .get(query.owner, artKey)
        if (artRow && isAllowedForAudience(artRow.audience_scope as AudienceScope, String(artRow.sensitivity), other)) {
          seenArts.add(artKey)
          relatedArtifacts.push({
            artifactKey: artKey,
            artifactKind: String(artRow.artifact_kind),
            title: String(artRow.title),
            state: String(artRow.state),
            trustTier: edge.trustTier as EdgeTrustTier,
            confidence: edge.confidence,
            rationale: query.caller === 'owner' ? edge.rationale : '同一受众内的制品',
          })
        }
      }
    }

    // 6. Build Token-Budgeted Cryptographic Nonce-Fenced Block for Upper Agent
    const budget = query.tokenBudget ?? 1800
    const lines: string[] = [
      `[WORKFLOW_STATE]: ${workflowState}`,
      ...matchedSituations.map(
        (s) => `[SITUATION ${s.situationId} (${s.lifecycle})] ${s.title}\n  脉络: ${s.synthesizedContext.slice(-420)}`,
      ),
      ...activeClaims.map(
        (c) => `[CLAIM ${c.predicate}:${c.topicKey} status=${c.status}] ${c.value} (src=${c.sourceRef})`,
      ),
      ...conflicts.map(
        (cf) =>
          `[CONFLICT ${cf.predicate}:${cf.topicKey}] ${cf.claims.map((x) => `"${x.value}"@${x.audienceScope}`).join(' vs ')}`,
      ),
      ...openLoops.map(
        (l) => `[LOOP ${l.state} ${l.priority}] ${l.title} (stream=${l.streamId}${l.claimedByPeerId ? `, peer=${l.claimedByPeerId}` : ''})`,
      ),
      ...relatedArtifacts.map(
        (a) => `[ARTIFACT ${a.artifactKey} (${a.state}) tier=${a.trustTier} conf=${a.confidence}] ${a.title} — ${a.rationale}`,
      ),
    ]

    let assembled = lines.join('\n')
    while (estimateTokens(assembled) > budget && assembled.length > 200) {
      assembled = `${assembled.slice(0, Math.floor(assembled.length * 0.82))}…`
    }

    const { nonce, fenced } = wrapWithCryptographicNonce(assembled, `perception-core:${query.caller}`)
    const latencyMs = Number((performance.now() - t0).toFixed(2))

    return {
      nonce,
      caller: query.caller,
      workflowState,
      matchedSituations,
      activeClaims,
      conflicts,
      openLoops,
      relatedArtifacts,
      strippedByAudienceTaint,
      redlineWarnings: [...redlineWarnings],
      fencedPromptBlock: fenced,
      estimatedTokens: estimateTokens(fenced),
      latencyMs,
    }
  }

  private findRosterForScope(owner: string, scope: AudienceScope) {
    const rows = this.db.prepare(`SELECT members_json, external_members_json, sensitivity
      FROM stream_rosters WHERE owner=? AND audience_scope=? LIMIT 2`).all(owner, scope)
    const row = rows[0]
    if (!row) return
    return {
      members: new Set(JSON.parse(String(row.members_json)) as string[]),
      blocked: rows.length !== 1 || row.sensitivity !== 'normal' || JSON.parse(String(row.external_members_json)).length !== 0,
    }
  }
}
