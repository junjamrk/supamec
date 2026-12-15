import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactPerceptionEvent, EdgeTrustTier, EpisodeRecord, StructuredModelPort } from '../types.ts'
import { canonicalNodePair } from '../graph/situation-mappers.ts'
import { querySameStreamOpenSituations, scopedReplySituation } from '../storage/unified-core-codecs.ts'
import {
  type ConceptGroup,
  extractMatchedConcepts,
  extractRareIdentifiers,
  extractSpecificTokens,
  SearchFtsIndex,
} from '../indexing/cjk-fts.ts'
import type { IdentityMatcher } from '../indexing/identity-matcher.ts'
import { blobToVector, cosineSimilarity, embedText, vectorToBlob } from '../indexing/local-vector.ts'

export interface DeicticConstraint {
  expectedKinds: Set<string>
  windowStartMs: number
  windowEndMs: number
  referencedActorIds: Array<{ personId: string; confidence: number; ambiguous: boolean }>
  rareIds: string[]
  concepts: string[]
  specificTokens: string[]
  isForwardPromise: boolean
}

export interface ArtifactResolutionMatch {
  artifactKey: string
  situationId: string | null
  trustTier: EdgeTrustTier
  confidence: number
  rationale: string
}

export interface SituationMatchDecision {
  situationId: string | null
  trustTier: EdgeTrustTier
  confidence: number
  rationale: string
  weakCandidateSituationIds: string[]
  linkedArtifacts: ArtifactResolutionMatch[]
  reverseClosedEpisodeIds: string[]
}

const FORWARD_PROMISE_RE =
  /(?:我(?:待会|马上|稍后|今晚|下午|现在|这就)(?:提|发|推|建|补|写).{0,12}(?:pr|mr|分支|commit|文档|方案|工单)|will\s+(?:open|submit|push)\s+(?:a\s+)?(?:pr|mr|branch|doc))/iu

export function parseDeicticConstraints(
  text: string,
  refTsMs: number,
  identity: IdentityMatcher,
  opts: { streamId?: string; speakerId?: string; conceptGroups?: readonly ConceptGroup[]; identifierPatterns?: readonly RegExp[]; ticketTerms?: readonly string[] } = {},
): DeicticConstraint {
  const expectedKinds = new Set<string>()
  if (/(?:\bpr\b|\bmr\b|拉取请求|合并请求|合入|代码评审)/iu.test(text)) expectedKinds.add('pr')
  if (/(?:分支|branch|commit|提交)/iu.test(text)) {
    expectedKinds.add('git_branch')
    expectedKinds.add('commit')
    expectedKinds.add('pr')
  }
  if (/(?:文档|方案|prd|rfc|wiki|纪要|评审的文档)/iu.test(text)) expectedKinds.add('doc')
  if (/(?:工单|bug|单子|告警|报警|异常|ticket|issue)/iu.test(text) || opts.ticketTerms?.some(term => text.toLowerCase().includes(term))) {
    expectedKinds.add('ticket')
    expectedKinds.add('alert')
  }
  if (/(?:构建|编译|流水线|部署|build|pipeline)/iu.test(text)) expectedKinds.add('build')

  // Relative temporal anchor parsing
  let windowStartMs = refTsMs - 14 * 86_400_000
  let windowEndMs = refTsMs + 2 * 3_600_000
  if (/(?:刚提|刚刚|刚才|刚发|刚合|just\s+now)/iu.test(text)) {
    windowStartMs = refTsMs - 6 * 3_600_000
    windowEndMs = refTsMs + 30 * 60_000
  } else if (/(?:昨天|昨日|yesterday)/iu.test(text)) {
    windowStartMs = refTsMs - 48 * 3_600_000
    windowEndMs = refTsMs - 8 * 3_600_000
  } else if (/(?:今天|上午|下午|早些时候|today)/iu.test(text)) {
    windowStartMs = refTsMs - 20 * 3_600_000
    windowEndMs = refTsMs + 2 * 3_600_000
  }

  // Strip `[SpeakerName]` transcript headers and `@Addressee` tags so only true deictic
  // third-party/first-person artifact authors ("老张刚提的", "我刚提的") are extracted as `referencedActorIds`!
  const bodyForAuthorScan = text
    .replace(/\[[^\]]+\]/gu, ' ')
    .replace(/@[\u4e00-\u9fa5A-Za-z0-9_.-]+/gu, ' ')
  const mentions = identity.scanText(bodyForAuthorScan, opts)
  return {
    expectedKinds,
    windowStartMs,
    windowEndMs,
    referencedActorIds: mentions.map((m) => ({
      personId: m.personId,
      confidence: m.confidence,
      ambiguous: m.ambiguous,
    })),
    rareIds: extractRareIdentifiers(text, opts.identifierPatterns),
    concepts: extractMatchedConcepts(text, opts.conceptGroups),
    specificTokens: extractSpecificTokens(text, opts.conceptGroups),
    isForwardPromise: FORWARD_PROMISE_RE.test(text),
  }
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x))
}

/**
 * Cross-System Implicit Entity, Artifact & Situation Resolver:
 * - 3-Way RRF Candidate Blocking (`FTS5 + Local 256d Vector + Actor×Time`)
 * - Fellegi-Sunter Asymmetric Multi-Signal Scoring (with explicit actor-mismatch negative weight!)
 * - Tri-Zone Anti-Hairball Gate (`>= 0.82` auto-merge, `0.55..0.82` LLM Top-3 Judge or weak `RELATED_CANDIDATE` only)
 * - `pending_intent_anchors` reverse closure for forward-looking promises ("我待会提个 PR" -> PR arrives 35m later)
 */
export class CrossSourceResolver {
  private readonly db: DatabaseSync
  private readonly fts: SearchFtsIndex
  private readonly identity: IdentityMatcher

  constructor(db: DatabaseSync, fts: SearchFtsIndex, identity: IdentityMatcher) {
    this.db = db
    this.fts = fts
    this.identity = identity
  }

  isTombstoned(owner: string, nodeA: string, nodeB: string): boolean {
    const [a, b] = canonicalNodePair(nodeA, nodeB)
    const row = this.db
      .prepare('SELECT 1 FROM blocked_edge_tombstones WHERE owner = ? AND node_a = ? AND node_b = ?')
      .get(owner, a, b)
    return Boolean(row)
  }

  upsertArtifact(event: ArtifactPerceptionEvent): {
    reverseMatchedAnchors: Array<{ episodeId: string; situationId: string | null; confidence: number; rationale: string }>
    promise?: { situationId: string; sourceRef: string }
  } {
    const authorId = this.identity.resolveHandleOrId(event.authorId) ?? event.authorId ?? null
    const collaborators = (event.collaboratorIds ?? []).map((c) => this.identity.resolveHandleOrId(c) ?? c)
    const textForEmb = `${event.title} ${event.summary ?? ''} ${(event.touchedPaths ?? []).join(' ')} ${(event.explicitRefs ?? []).join(' ')}`
    const vec = embedText(textForEmb, this.fts.conceptGroups)

    const existing = this.db
      .prepare('SELECT created_at, situation_id FROM artifacts_index WHERE artifact_key = ? AND owner = ?')
      .get(event.artifactKey, event.owner) as { created_at?: number; situation_id?: string | null } | undefined

    this.db
      .prepare(
        `INSERT INTO artifacts_index(
          artifact_key, owner, situation_id, artifact_kind, title, summary,
          author_id, collaborators_json, touched_paths_json, explicit_refs_json,
          state, audience_scope, sensitivity, project_key, embedding_blob, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(artifact_key) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          author_id = COALESCE(excluded.author_id, artifacts_index.author_id),
          collaborators_json = excluded.collaborators_json,
          touched_paths_json = excluded.touched_paths_json,
          explicit_refs_json = excluded.explicit_refs_json,
          state = excluded.state,
          updated_at = excluded.updated_at,
          embedding_blob = excluded.embedding_blob`,
      )
      .run(
        event.artifactKey,
        event.owner,
        existing?.situation_id ?? null,
        event.artifactKind,
        event.title,
        event.summary ?? '',
        authorId,
        JSON.stringify(collaborators),
        JSON.stringify(event.touchedPaths ?? []),
        JSON.stringify(event.explicitRefs ?? []),
        event.state,
        event.audienceScope,
        event.sensitivity ?? 'normal',
        event.projectHint ?? null,
        vectorToBlob(vec),
        existing?.created_at ?? event.timestampMs,
        event.timestampMs,
      )

    this.fts.upsert(`art:${event.artifactKey}`, 'artifact', event.owner, event.title, textForEmb)

    // Reverse-match against `pending_intent_anchors` ("我待会提个 PR" spoken before artifact existed!)
    const openAnchors = this.db
      .prepare(
        `SELECT * FROM pending_intent_anchors
         WHERE owner = ? AND matched_artifact_key IS NULL AND expires_at >= ? AND created_at <= ?`,
      )
      .all(event.owner, event.timestampMs, event.timestampMs + 60_000) as Array<Record<string, unknown>>

    const reverseMatchedAnchors: Array<{ episodeId: string; situationId: string | null; confidence: number; rationale: string }> = []

    const artConcepts = new Set(extractMatchedConcepts(textForEmb, this.fts.conceptGroups))
    const artTokens = new Set(extractSpecificTokens(textForEmb, this.fts.conceptGroups))

    for (const anc of openAnchors) {
      const expectedKind = String(anc.expected_kind)
      if (expectedKind !== 'any' && expectedKind !== event.artifactKind) continue
      const ancActor = anc.actor_id == null ? null : String(anc.actor_id)
      const actorMatch = ancActor && authorId ? (ancActor === authorId ? 1 : -1) : 0
      if (actorMatch === -1) continue

      const ancVec = blobToVector(anc.embedding_blob)
      const sem = cosineSimilarity(vec, ancVec)
      const kws = JSON.parse(String(anc.keywords_json ?? '[]')) as string[]
      const kwHits = kws.filter((k) => artConcepts.has(k) || artTokens.has(k)).length
      const dtMin = Math.max(0, (event.timestampMs - Number(anc.created_at)) / 60_000)
      const timeScore = Math.exp(-dtMin / 120)

      const conf = sigmoid(-0.8 + 1.8 * (actorMatch === 1 ? 1 : 0) + 1.6 * sem + 0.9 * kwHits + 0.9 * timeScore)
      if (conf >= 0.8 && actorMatch === 1 && kwHits > 0) {
        this.db
          .prepare('UPDATE pending_intent_anchors SET matched_artifact_key = ? WHERE anchor_id = ?')
          .run(event.artifactKey, String(anc.anchor_id))
        reverseMatchedAnchors.push({
          episodeId: String(anc.episode_id),
          situationId: anc.situation_id == null ? null : String(anc.situation_id),
          confidence: Number(conf.toFixed(3)),
          rationale: `前向承诺反向闭合：${authorId ?? '作者'}在 ${Math.round(dtMin)} 分钟前预告创建该 ${event.artifactKind}（${event.artifactKey}）`,
        })
      }
    }

    // The situation is assigned after intent extraction. Recover the original
    // message even when PR creation and merge occurred in separate runs.
    const matches = this.db.prepare(`
      SELECT e.situation_id AS situationId, json_extract(e.event_refs_json, '$[0]') AS sourceRef
      FROM pending_intent_anchors p JOIN situation_episodes e USING(owner, episode_id)
      JOIN artifacts_index a ON a.owner=p.owner AND a.artifact_key=p.matched_artifact_key
      WHERE p.owner=? AND p.matched_artifact_key=? AND p.actor_id=a.author_id
        AND p.expected_kind=a.artifact_kind AND json_array_length(e.event_refs_json)=1 LIMIT 2
    `).all(event.owner, event.artifactKey) as { situationId: string; sourceRef: string }[]
    return { reverseMatchedAnchors, promise: matches.length === 1 ? matches[0] : undefined }
  }

  /**
   * Resolves an Episode against existing Artifacts and active Situations using 3-way RRF + Fellegi-Sunter
   * + Tri-Zone Anti-Hairball Gate (+ optional LLM Judge for gray-zone pairs).
   */
  async resolveEpisodeLinks(
    episode: EpisodeRecord,
    model?: StructuredModelPort,
    replyTo?: string | null,
  ): Promise<SituationMatchDecision> {
    if (episode.sourceKind === 'im_subthread' && (episode.accountId || episode.streamId.startsWith('ref:'))) {
      const id = scopedReplySituation(this.db, episode, replyTo)
      const situationId = id && !this.isTombstoned(episode.owner, `ep:${episode.episodeId}`, `sit:${id}`) ? id : null
      return { situationId, trustTier: 'hard_structural', confidence: 1, rationale: situationId ? '同账号直接回复' : '独立会话',
        weakCandidateSituationIds: [], linkedArtifacts: [], reverseClosedEpisodeIds: [] }
    }
    const constraint = parseDeicticConstraints(episode.cleanDigest, episode.endTs, this.identity, {
      conceptGroups: this.fts.conceptGroups, identifierPatterns: this.fts.identifierPatterns, ticketTerms: this.fts.ticketTerms,
      streamId: episode.streamId,
      speakerId: episode.participantIds[0],
    })
    const epVec = embedText(episode.cleanDigest, this.fts.conceptGroups)

    // 1. Match Artifacts (3-way RRF: FTS5 + Vector + Actor×Time)
    const linkedArtifacts = await this.matchArtifactsForEpisode(episode, constraint, epVec, model)

    // Register forward-looking pending anchor if speaker promised a future PR/doc/branch not yet present
    if (constraint.isForwardPromise && linkedArtifacts.length === 0) {
      const expectedKind = [...constraint.expectedKinds][0] ?? 'any'
      const anchorId = `pia_${createHash('sha256').update(`${episode.episodeId}|${expectedKind}`).digest('hex').slice(0, 16)}`
      this.db
        .prepare(
          `INSERT OR IGNORE INTO pending_intent_anchors(
            anchor_id, owner, episode_id, situation_id, actor_id, expected_kind,
            keywords_json, audience_scope, embedding_blob, created_at, expires_at, matched_artifact_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          anchorId,
          episode.owner,
          episode.episodeId,
          episode.situationId,
          episode.participantIds[0] ?? null,
          expectedKind,
          JSON.stringify([...constraint.concepts, ...constraint.specificTokens].slice(0, 16)),
          episode.audienceScope,
          vectorToBlob(epVec),
          episode.endTs,
          episode.endTs + 24 * 3_600_000,
        )
    }

    // If a high-confidence linked artifact already belongs to a non-tombstoned Situation, bridge directly!
    const hardOrStrongArt = linkedArtifacts.find(
      (a) =>
        a.situationId &&
        a.trustTier !== 'candidate_weak' &&
        (a.trustTier === 'hard_structural' || a.confidence >= 0.84) &&
        !this.isTombstoned(episode.owner, `ep:${episode.episodeId}`, `sit:${a.situationId}`),
    )
    if (hardOrStrongArt?.situationId) {
      return {
        situationId: hardOrStrongArt.situationId,
        trustTier: hardOrStrongArt.trustTier,
        confidence: hardOrStrongArt.confidence,
        rationale: `通过关联制品 ${hardOrStrongArt.artifactKey} 归并事态（${hardOrStrongArt.rationale}）`,
        weakCandidateSituationIds: [],
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    // 1b. Same-stream open-loop continuation (e.g., 1:1 DM follow-up / closure / counter-question
    //     like "好了" or "方案文档 review 完了吗？" arriving after the initial DM turn already flushed)
    if (constraint.concepts.length === 0 && episode.audienceScope.startsWith('dm:')) {
      const sameStreamOpen = querySameStreamOpenSituations(
        this.db,
        episode.owner,
        episode.streamId,
        episode.endTs - 24 * 3_600_000,
      )
      if (
        sameStreamOpen.length === 1 &&
        !this.isTombstoned(episode.owner, `ep:${episode.episodeId}`, `sit:${sameStreamOpen[0]!.situation_id}`)
      ) {
        return {
          situationId: sameStreamOpen[0]!.situation_id,
          trustTier: 'hard_structural',
          confidence: 0.98,
          rationale: `同 1v1 会话 (${episode.streamId}) 未结事项直接续接`,
          weakCandidateSituationIds: [],
          linkedArtifacts,
          reverseClosedEpisodeIds: [],
        }
      }
    }

    // 2. Match against Active Situations (Cross-Room / Cross-Source Situation Resolution)
    const activeSituations = this.db
      .prepare(
        `SELECT s.*,
                (SELECT group_concat(clean_digest, ' ') FROM situation_episodes e WHERE e.situation_id = s.situation_id) AS ep_text,
                (SELECT group_concat(participants_json, ',') FROM situation_episodes e WHERE e.situation_id = s.situation_id) AS ep_parts,
                (SELECT group_concat(stream_id, ',') FROM situation_episodes e WHERE e.situation_id = s.situation_id) AS ep_streams
         FROM situations s
         WHERE s.owner = ? AND s.lifecycle IN ('emerging', 'active', 'blocked', 'resolved')
           AND NOT EXISTS (SELECT 1 FROM situation_episodes e WHERE e.situation_id=s.situation_id AND e.episode_id GLOB 'ep_channel_*')
         ORDER BY s.last_activity_at DESC
         LIMIT 40`,
      )
      .all(episode.owner) as Array<Record<string, unknown>>

    if (activeSituations.length === 0) {
      return {
        situationId: null,
        trustTier: 'hard_structural',
        confidence: 1.0,
        rationale: '首个活跃事态节点',
        weakCandidateSituationIds: [],
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    const epRareSet = new Set(constraint.rareIds)
    const epConceptSet = new Set(constraint.concepts)
    const epSpecificSet = new Set(constraint.specificTokens)
    const epParticipantSet = new Set(episode.participantIds)

    const scoredSits: Array<{
      situationId: string
      title: string
      trustTier: EdgeTrustTier
      score: number
      logOdds: number
      rationale: string
    }> = []

    for (const row of activeSituations) {
      const sitId = String(row.situation_id)
      if (this.isTombstoned(episode.owner, `ep:${episode.episodeId}`, `sit:${sitId}`)) continue

      const sitCorpus = `${String(row.title)} ${String(row.synthesized_context ?? '')} ${String(row.ep_text ?? '')}`
      const sitRareIds = extractRareIdentifiers(sitCorpus, this.fts.identifierPatterns)

      // Zone 1: Hard Structural Shared Rare ID (review number, ticket number, alert id)
      const sharedRare = sitRareIds.find((id) => epRareSet.has(id))
      if (sharedRare) {
        scoredSits.push({
          situationId: sitId,
          title: String(row.title),
          trustTier: 'hard_structural',
          score: 1.0,
          logOdds: 10,
          rationale: `共享精确结构锚点 "${sharedRare}"`,
        })
        continue
      }

      const sitConcepts = new Set(extractMatchedConcepts(sitCorpus, this.fts.conceptGroups))
      const sitSpecific = new Set(extractSpecificTokens(sitCorpus, this.fts.conceptGroups))
      const sharedConcepts = [...epConceptSet].filter((c) => sitConcepts.has(c))
      const sharedSpecific = [...epSpecificSet].filter((t) => sitSpecific.has(t) && !t.startsWith('concept:'))

      // Anti-Hairball Guard: NEVER merge two cross-room episodes on actor+time alone if they share
      // ZERO domain concepts and ZERO specific non-generic tokens!
      if (sharedConcepts.length === 0 && sharedSpecific.length === 0) {
        continue
      }

      const sitStreams = new Set(String(row.ep_streams ?? '').split(',').filter(Boolean))
      const sameStream = sitStreams.has(episode.streamId)

      const sitParts = new Set<string>()
      for (const m of String(row.ep_parts ?? '').matchAll(/"([^"]+)"/gu)) {
        const pid = m[1]!
        // Exclude owner self from counting as distinguishing counterparty overlap
        const actor = this.identity.getActor(pid)
        if (!actor?.isOwner) sitParts.add(pid)
      }
      const sharedNonOwnerActors = [...epParticipantSet].filter((p) => sitParts.has(p))

      const sitVec = blobToVector(row.embedding_blob) ?? embedText(sitCorpus, this.fts.conceptGroups)
      const sem = Math.max(0, cosineSimilarity(epVec, sitVec))
      const dtHours = Math.abs(episode.endTs - Number(row.last_activity_at)) / 3_600_000
      const timeKernel = Math.exp(-dtHours / 36)

      // Fellegi-Sunter log-odds composite
      const logOdds =
        -1.35 +
        (sameStream ? 1.25 : 0) +
        sharedConcepts.length * 1.65 +
        Math.min(3, sharedSpecific.length) * 0.62 +
        (sharedNonOwnerActors.length > 0 ? 1.15 : 0) +
        sem * 1.35 +
        timeKernel * 0.85

      const prob = Number(sigmoid(logOdds).toFixed(3))
      const evidenceParts: string[] = []
      if (sameStream) evidenceParts.push(`同会话(${episode.streamId})`)
      if (sharedNonOwnerActors.length > 0) {
        const names = sharedNonOwnerActors.map((id) => this.identity.getActor(id)?.canonicalName ?? id)
        evidenceParts.push(`同干系人(${names.join('/')})`)
      }
      if (sharedConcepts.length > 0) evidenceParts.push(`同业务概念(${sharedConcepts.join(',')})`)
      if (sharedSpecific.length > 0) evidenceParts.push(`共享特征词(${sharedSpecific.slice(0, 3).join('/')})`)
      evidenceParts.push(`时间距 ${dtHours.toFixed(1)}h`)

      scoredSits.push({
        situationId: sitId,
        title: String(row.title),
        trustTier: 'soft_inferred',
        score: prob,
        logOdds,
        rationale: `跨源多信号共振 [${evidenceParts.join(' + ')}]`,
      })
    }

    scoredSits.sort((a, b) => b.logOdds - a.logOdds)
    const top = scoredSits[0]
    if (!top) {
      return {
        situationId: null,
        trustTier: 'hard_structural',
        confidence: 1.0,
        rationale: '无重叠领域特征，独立建事态（防乱连）',
        weakCandidateSituationIds: [],
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    if (top.trustTier === 'hard_structural') {
      return {
        situationId: top.situationId,
        trustTier: 'hard_structural',
        confidence: 1.0,
        rationale: top.rationale,
        weakCandidateSituationIds: [],
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    const runnerUp = scoredSits[1]
    const margin = runnerUp ? top.score - runnerUp.score : 1.0
    const logOddsGap = runnerUp ? top.logOdds - runnerUp.logOdds : 10.0

    // Zone 2: High-Confidence Auto-Merge (>= 0.82 and decisive probability or log-odds margin)
    if (top.score >= 0.82 && (margin >= 0.12 || logOddsGap >= 0.95)) {
      return {
        situationId: top.situationId,
        trustTier: 'soft_inferred',
        confidence: top.score,
        rationale: top.rationale,
        weakCandidateSituationIds: [],
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    // Zone 3: Gray Zone (0.55 <= score < 0.82) -> Escalate to ModelPort Judge if available, else weak candidate ONLY!
    if (top.score >= 0.55) {
      if (model) {
        try {
          const top3 = scoredSits.slice(0, 3)
          const judged = await model.generateStructured<{
            selectedSituationId: string
            confidence: number
            rationale: string
          }>({
            purpose: 'artifact_judge',
            schemaName: 'SituationMergeJudge',
            systemPrompt:
              'Decide whether the incoming episode refers to the EXACT same ongoing engineering situation as one of the candidates, or return selectedSituationId="NONE" to abstain. Never merge distinct tasks just because they share a team or service.',
            userPrompt: JSON.stringify({
              incomingEpisode: {
                streamId: episode.streamId,
                participants: episode.participantIds,
                digest: episode.cleanDigest,
              },
              candidates: top3,
            }),
            jsonSchema: {
              type: 'object',
              properties: {
                selectedSituationId: { type: 'string' },
                confidence: { type: 'number' },
                rationale: { type: 'string' },
              },
              required: ['selectedSituationId', 'confidence', 'rationale'],
            },
            parse: (raw) => raw as { selectedSituationId: string; confidence: number; rationale: string },
          })
          if (
            judged.selectedSituationId !== 'NONE' &&
            judged.confidence >= 0.8 &&
            top3.some((c) => c.situationId === judged.selectedSituationId)
          ) {
            return {
              situationId: judged.selectedSituationId,
              trustTier: 'soft_inferred',
              confidence: Number(judged.confidence.toFixed(3)),
              rationale: `LLM 灰区裁决归并：${judged.rationale}`,
              weakCandidateSituationIds: [],
              linkedArtifacts,
              reverseClosedEpisodeIds: [],
            }
          }
        } catch {
          // Safe fallback to weak candidate edge without hard merge
        }
      }

      return {
        situationId: null,
        trustTier: 'candidate_weak',
        confidence: top.score,
        rationale: `灰区保守隔离（score=${top.score}）：仅挂弱提示边，不硬合并事态`,
        weakCandidateSituationIds: scoredSits.filter((s) => s.score >= 0.55).slice(0, 2).map((s) => s.situationId),
        linkedArtifacts,
        reverseClosedEpisodeIds: [],
      }
    }

    return {
      situationId: null,
      trustTier: 'hard_structural',
      confidence: 1.0,
      rationale: '低于关联阈值，新建独立事态',
      weakCandidateSituationIds: [],
      linkedArtifacts,
      reverseClosedEpisodeIds: [],
    }
  }

  private async matchArtifactsForEpisode(
    episode: EpisodeRecord,
    constraint: DeicticConstraint,
    epVec: Float32Array,
    model?: StructuredModelPort,
  ): Promise<ArtifactResolutionMatch[]> {
    const allArtifacts = this.db
      .prepare('SELECT * FROM artifacts_index WHERE owner = ? ORDER BY updated_at DESC LIMIT 100')
      .all(episode.owner) as Array<Record<string, unknown>>
    if (allArtifacts.length === 0) return []

    // 3-Way RRF Candidate Blocking: (1) FTS5, (2) Vector Cosine, (3) Actor × Temporal Window
    const ftsHits = this.fts.search(episode.owner, episode.cleanDigest, { docKind: 'artifact', limit: 20 })
    const ftsRank = new Map(ftsHits.map((h, i) => [h.docId.replace(/^art:/u, ''), i + 1]))

    const vecRanked = allArtifacts
      .map((a) => ({
        key: String(a.artifact_key),
        sim: cosineSimilarity(epVec, blobToVector(a.embedding_blob)),
      }))
      .filter((x) => x.sim > 0.1)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 20)
    const vecRank = new Map(vecRanked.map((x, i) => [x.key, i + 1]))

    const refActorSet = new Set(constraint.referencedActorIds.map((a) => a.personId))
    const actorTimeRanked = allArtifacts
      .filter((a) => {
        const ts = Number(a.updated_at)
        const inTime = ts >= constraint.windowStartMs && ts <= constraint.windowEndMs
        const author = a.author_id == null ? '' : String(a.author_id)
        const collabs = JSON.parse(String(a.collaborators_json ?? '[]')) as string[]
        const actorHit =
          refActorSet.size === 0
            ? episode.participantIds.includes(author)
            : refActorSet.has(author) || collabs.some((c) => refActorSet.has(c))
        return inTime && actorHit
      })
      .slice(0, 20)
    const actorTimeRank = new Map(actorTimeRanked.map((a, i) => [String(a.artifact_key), i + 1]))

    // Union RRF top-15 candidates
    const rrfScores = new Map<string, number>()
    for (const a of allArtifacts) {
      const k = String(a.artifact_key)
      let rrf = 0
      if (ftsRank.has(k)) rrf += 1 / (60 + ftsRank.get(k)!)
      if (vecRank.has(k)) rrf += 1 / (60 + vecRank.get(k)!)
      if (actorTimeRank.has(k)) rrf += 1.25 / (60 + actorTimeRank.get(k)!)
      if (rrf > 0 || constraint.rareIds.length > 0) rrfScores.set(k, rrf)
    }

    const blocked = allArtifacts
      .filter((a) => rrfScores.has(String(a.artifact_key)))
      .sort((a, b) => (rrfScores.get(String(b.artifact_key)) ?? 0) - (rrfScores.get(String(a.artifact_key)) ?? 0))
      .slice(0, 20)

    const epRare = new Set(constraint.rareIds)
    const epConcepts = new Set(constraint.concepts)
    const epSpecific = new Set(constraint.specificTokens)
    const unambiguousRefActors = constraint.referencedActorIds.filter((a) => !a.ambiguous && a.confidence >= 0.9)

    const scored: Array<ArtifactResolutionMatch & { title: string }> = []

    for (const a of blocked) {
      const key = String(a.artifact_key)
      if (this.isTombstoned(episode.owner, `ep:${episode.episodeId}`, `art:${key}`)) continue
      const sitId = a.situation_id == null ? null : String(a.situation_id)
      const kind = String(a.artifact_kind)
      const author = a.author_id == null ? null : String(a.author_id)
      const collabs = JSON.parse(String(a.collaborators_json ?? '[]')) as string[]
      const explicitRefs = (JSON.parse(String(a.explicit_refs_json ?? '[]')) as string[]).map((r) => r.toLowerCase())
      const artText = `${key} ${String(a.title)} ${String(a.summary)} ${String(a.touched_paths_json)}`
      const artRare = new Set([...extractRareIdentifiers(artText, this.fts.identifierPatterns), ...explicitRefs, key.toLowerCase()])

      // Hard ID match (!841, #418, INC-4921, exact doc token)
      const hardId = [...epRare].find((id) => artRare.has(id) || key.toLowerCase().endsWith(id))
      if (hardId) {
        scored.push({
          artifactKey: key,
          situationId: sitId,
          title: String(a.title),
          trustTier: 'hard_structural',
          confidence: 1.0,
          rationale: `命中显式制品标识 "${hardId}"`,
        })
        continue
      }

      // Kind filter check
      if (constraint.expectedKinds.size > 0 && !constraint.expectedKinds.has(kind)) {
        continue
      }

      const artConcepts = new Set(extractMatchedConcepts(artText, this.fts.conceptGroups))
      const artSpecific = new Set(extractSpecificTokens(artText, this.fts.conceptGroups))
      const conceptHits = [...epConcepts].filter((c) => artConcepts.has(c))
      const specificHits = [...epSpecific].filter((t) => artSpecific.has(t) && !t.startsWith('concept:'))
      const sem = Math.max(0, cosineSimilarity(epVec, blobToVector(a.embedding_blob)))

      // Asymmetric temporal kernel
      const dtMs = episode.endTs - Number(a.updated_at)
      let timeFeat = 0
      if (dtMs >= 0) {
        const tauMs = /(?:刚提|刚刚|刚才)/iu.test(episode.cleanDigest) ? 6 * 3_600_000 : 72 * 3_600_000
        timeFeat = Math.exp(-dtMs / tauMs)
      } else if (dtMs >= -2 * 3_600_000) {
        timeFeat = Math.exp(-Math.abs(dtMs) / (45 * 60_000))
      }

      // Fellegi-Sunter Actor Agreement vs Hard Disagreement Penalty (-1.8 log-odds!)
      let actorWeight = 0
      if (unambiguousRefActors.length > 0) {
        const matchesRef = unambiguousRefActors.some(
          (ra) => ra.personId === author || collabs.includes(ra.personId),
        )
        actorWeight = matchesRef ? 1.55 : author ? -1.85 : -0.3
      } else if (constraint.referencedActorIds.length > 0) {
        // Ambiguous surname (e.g., 2 张s in group): scaled partial boost
        const matchAmb = constraint.referencedActorIds.find((ra) => ra.personId === author)
        actorWeight = matchAmb ? 1.1 * matchAmb.confidence : -0.5
      } else if (author && episode.participantIds.includes(author)) {
        actorWeight = 0.65
      }

      const kindBoost = constraint.expectedKinds.has(kind) ? 0.65 : 0
      const logOdds =
        -1.55 +
        actorWeight +
        kindBoost +
        conceptHits.length * 1.6 +
        Math.min(3, specificHits.length) * 0.55 +
        sem * 1.4 +
        timeFeat * 1.1

      const prob = Number(sigmoid(logOdds).toFixed(3))
      if (prob < 0.48) continue

      const reasons: string[] = []
      if (actorWeight > 0 && author) {
        reasons.push(`作者匹配(${this.identity.getActor(author)?.canonicalName ?? author})`)
      }
      if (conceptHits.length > 0) reasons.push(`概念对齐(${conceptHits.join(',')})`)
      if (specificHits.length > 0) reasons.push(`词项(${specificHits.slice(0, 3).join('/')})`)
      if (timeFeat > 0.5) reasons.push('时间紧邻')

      scored.push({
        artifactKey: key,
        situationId: sitId,
        title: String(a.title),
        trustTier: 'soft_inferred',
        confidence: prob,
        rationale: `跨系统无ID对齐 [${reasons.join(' + ')}]`,
      })
    }

    scored.sort((a, b) => b.confidence - a.confidence)
    if (scored.length === 0) return []

    const best = scored[0]!
    if (best.trustTier === 'hard_structural') {
      return scored.filter((s) => s.trustTier === 'hard_structural')
    }

    const second = scored[1]
    const margin = second ? best.confidence - second.confidence : 1.0
    if (best.confidence >= 0.82 && margin >= 0.12) {
      return [best]
    }

    // Gray zone Top-3 LLM Judge with explicit "NONE" abstention
    if (best.confidence >= 0.55 && model) {
      try {
        const top3 = scored.slice(0, 3)
        const judged = await model.generateStructured<{
          selectedArtifactKey: string
          confidence: number
          rationale: string
        }>({
          purpose: 'artifact_judge',
          schemaName: 'ArtifactLinkJudge',
          systemPrompt:
            'Select the artifact referenced by the chat episode from the top candidates, or return selectedArtifactKey="NONE" if none clearly match.',
          userPrompt: JSON.stringify({
            episodeDigest: episode.cleanDigest,
            candidates: top3,
          }),
          jsonSchema: {
            type: 'object',
            properties: {
              selectedArtifactKey: { type: 'string' },
              confidence: { type: 'number' },
              rationale: { type: 'string' },
            },
            required: ['selectedArtifactKey', 'confidence', 'rationale'],
          },
          parse: (raw) => raw as { selectedArtifactKey: string; confidence: number; rationale: string },
        })
        const picked = top3.find((c) => c.artifactKey === judged.selectedArtifactKey)
        if (picked && judged.selectedArtifactKey !== 'NONE' && judged.confidence >= 0.78) {
          return [
            {
              ...picked,
              trustTier: 'soft_inferred',
              confidence: Number(judged.confidence.toFixed(3)),
              rationale: `LLM 跨系统裁决：${judged.rationale}`,
            },
          ]
        }
      } catch {
        // Fall through to candidate_weak
      }
    }

    if (best.confidence >= 0.55) {
      return [{ ...best, trustTier: 'candidate_weak' }]
    }
    return []
  }
}
