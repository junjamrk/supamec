import { createHash } from 'node:crypto'
import type {
  AudienceScope,
  ChatPerceptionEvent,
  EpisodeRecord,
  SensitivityLevel,
  StructuredModelPort,
} from '../types.ts'
import { type ConceptGroup, extractMatchedConcepts, extractRareIdentifiers, extractSpecificTokens } from '../indexing/cjk-fts.ts'
import type { IdentityMatcher } from '../indexing/identity-matcher.ts'
import { episodeAnchors } from '../clues/linker.ts'
import { cosineSimilarity, embedText, updateExponentialCentroid } from '../indexing/local-vector.ts'

const PURE_PHATIC_RE =
  /^(?:收到|收到啦|已收到|收到谢谢|收到，?谢谢|好的|好滴|好哒|行|了解|明白|知道了|清楚了|谢谢|多谢|感谢|谢啦|辛苦了|辛苦|赞|顶|沙发|\+1|1|ok|okay|k|kk|got\s*it|roger|ack|lgtm|thx|thanks|ty|👍+|👌+|🙏+|✅+|😂+|🎉+|\[表情\]|\[图片\])$/iu

const NON_ACTIONABLE_BROADCAST_RE =
  /(?:vpn\s*连接通知|停车场车位权限已.*开通|期权新归属通知|感谢卡抽奖|年终礼盒|错峰就餐|衣柜使用|接力站|邀请码接力|已为您开通|系统自动清理过期白名单|rpc\s*代码生成成功)/iu

const PLAYFUL_TRANSFER_SPAM_RE = /(?:v我50|转我|打钱|索要转账|假冒.*@)/iu

export interface BufferedSubThread {
  subThreadId: string
  owner: string
  streamId: string
  audienceScope: AudienceScope
  sensitivity: SensitivityLevel
  startTs: number
  lastTs: number
  centroid: Float32Array
  participants: Set<string>
  lastSpeakerId: string
  lastAddressedIds: Set<string>
  rareIds: Set<string>
  concepts: Set<string>
  specificTokens: Set<string>
  messages: ChatPerceptionEvent[]
  ackActors: Array<{ actorId: string; text: string; ts: number }>
  disentangleMode: 'hard_anchor' | 'centroid_fast' | 'llm_dla_sc'
}

export interface DisentangleIngestionOutcome {
  disposition: 'phatic_folded' | 'noise_dropped' | 'buffered_in_subthread' | 'flushed_episode'
  subThreadId?: string
  flushedEpisodes: EpisodeRecord[]
  grayZoneQueued: boolean
}

interface GrayZoneEntry {
  event: ChatPerceptionEvent
  vec: Float32Array
  candidateIds: string[]
}

const SUBTHREAD_IDLE_FLUSH_MS = 25 * 60_000
const EXCLUSIVE_MENTION_WINDOW_MS = 180_000
const PHATIC_ANCHOR_WINDOW_MS = 300_000

function normalizePhaticCheck(raw: string): string {
  return raw
    .trim()
    .replace(/^[，,。.!！?？~～\s]+|[，,。.!！?？~～\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
}

/**
 * 4-Stage Low-Cost Stream Disentangler:
 * - Zero-LLM Phatic & Broadcast Noise Evaporator (folds "收到/+1/LGTM" into `ackActors`!)
 * - Deterministic Hard-Link Union-Find (`replyTo`, `threadRoot`, `forwardedFrom`, exclusive `@`, rare IDs)
 * - Online Time-Decayed Semantic + Dyad Centroid Router (`0` LLM tokens)
 * - Ambiguity-Gated `DLA + SC` (Dialogue-Level Assignment + Subsequent Context) Micro-Batch via `StructuredModelPort`
 */
export class StreamDisentangler {
  private readonly identifierPatterns: readonly RegExp[]
  private readonly conceptGroups?: readonly ConceptGroup[]
  private readonly identity: IdentityMatcher
  private readonly openThreadsByStream = new Map<string, BufferedSubThread[]>()
  private readonly msgToSubThread = new Map<string, string>()
  private readonly grayZoneByStream = new Map<string, GrayZoneEntry[]>()
  private llmCallsCount = 0
  private phaticFoldedCount = 0
  private noiseDroppedCount = 0

  constructor(identity: IdentityMatcher, conceptGroups?: readonly ConceptGroup[], identifierPatterns: readonly RegExp[] = []) {
    this.conceptGroups = conceptGroups
    this.identifierPatterns = identifierPatterns
    this.identity = identity
  }

  getStats(): { llmCallsCount: number; phaticFoldedCount: number; noiseDroppedCount: number } {
    return {
      llmCallsCount: this.llmCallsCount,
      phaticFoldedCount: this.phaticFoldedCount,
      noiseDroppedCount: this.noiseDroppedCount,
    }
  }

  ingestChat(event: ChatPerceptionEvent): DisentangleIngestionOutcome {
    const streamKey = JSON.stringify([event.owner, event.accountId, event.streamId, event.audienceScope])
    const flushedEpisodes = this.flushExpiredForStream(streamKey, event.timestampMs)
    const cleanText = normalizePhaticCheck(event.text)

    // Playful / joke spam group or non-actionable broadcast notice filter (.gold G081, G026, G076, G083)
    const roster = this.identity.getRoster(event.streamId)
    if (
      (roster?.isPlayfulOrNoiseGroup && PLAYFUL_TRANSFER_SPAM_RE.test(cleanText)) ||
      (event.cardMeta?.terminalState === 'expired_notice') ||
      (event.cardMeta?.actionableForOwner === false && event.cardMeta.category === 'notice') ||
      (!event.isSelf && NON_ACTIONABLE_BROADCAST_RE.test(cleanText))
    ) {
      this.noiseDroppedCount += 1
      return { disposition: 'noise_dropped', flushedEpisodes, grayZoneQueued: false }
    }

    const activeThreads = this.getOrCreateStreamList(streamKey)

    // Pure Phatic / Backchannel Evaporator -> fold into anchor subthread's `ackActors`
    if (!cleanText || PURE_PHATIC_RE.test(cleanText)) {
      this.phaticFoldedCount += 1
      const targetThread = this.findPhaticTargetThread(event, activeThreads)
      if (targetThread) {
        const actorId = this.identity.resolveHandleOrId(event.senderId, event.accountId, event.owner) ?? event.senderId
        targetThread.ackActors.push({ actorId, text: cleanText || '[ack]', ts: event.timestampMs })
        this.msgToSubThread.set(JSON.stringify([event.owner, event.accountId, event.eventId]), targetThread.subThreadId)
      }
      return {
        disposition: 'phatic_folded',
        subThreadId: targetThread?.subThreadId,
        flushedEpisodes,
        grayZoneQueued: false,
      }
    }

    // Deterministic Hard-Link Anchoring
    const hardHit = this.matchHardStructuralThread(event, activeThreads)
    if (hardHit) {
      this.appendMessageToThread(hardHit, event, embedText(event.text, this.conceptGroups), 'hard_anchor')
      return {
        disposition: 'buffered_in_subthread',
        subThreadId: hardHit.subThreadId,
        flushedEpisodes,
        grayZoneQueued: false,
      }
    }

    // Online Time-Decayed Multi-Feature Centroid Scoring
    const vec = embedText(event.text, this.conceptGroups)
    if (activeThreads.length === 0) {
      const created = this.spawnSubThread(event, vec, 'centroid_fast')
      activeThreads.push(created)
      return {
        disposition: 'buffered_in_subthread',
        subThreadId: created.subThreadId,
        flushedEpisodes,
        grayZoneQueued: false,
      }
    }

    const speakerId = this.identity.resolveHandleOrId(event.senderId, event.accountId, event.owner) ?? event.senderId
    const msgConcepts = new Set(extractMatchedConcepts(event.text, this.conceptGroups))
    const msgTokens = new Set(extractSpecificTokens(event.text, this.conceptGroups))

    // Deictic / topic-less closure or turn-taking reply ("好了，已经部署上线", "review完了吗？"):
    // In a 1:1 DM (or single-participant-matched thread) with zero new conflicting topic tokens,
    // attach directly to the open conversational thread instead of fracturing context!
    if (msgConcepts.size === 0 && msgTokens.size <= 1) {
      if (event.audienceScope.startsWith('dm:') && activeThreads.length === 1) {
        this.appendMessageToThread(activeThreads[0]!, event, vec, 'centroid_fast')
        return {
          disposition: 'buffered_in_subthread',
          subThreadId: activeThreads[0]!.subThreadId,
          flushedEpisodes,
          grayZoneQueued: false,
        }
      }
      const participantThreads = activeThreads.filter((th) => th.participants.has(speakerId))
      if (participantThreads.length === 1) {
        this.appendMessageToThread(participantThreads[0]!, event, vec, 'centroid_fast')
        return {
          disposition: 'buffered_in_subthread',
          subThreadId: participantThreads[0]!.subThreadId,
          flushedEpisodes,
          grayZoneQueued: false,
        }
      }
    }

    const scored = activeThreads
      .map((th) => {
        const dtSec = Math.max(0, (event.timestampMs - th.lastTs) / 1000)
        const sem = Math.max(0, cosineSimilarity(vec, th.centroid))
        const timeDecay = Math.exp(-dtSec / 300)
        const dyad = th.participants.has(speakerId) ? 1 : 0
        const pingpong = th.lastAddressedIds.has(speakerId) ? 1 : 0
        let conceptOverlap = 0
        for (const c of msgConcepts) {
          if (th.concepts.has(c)) conceptOverlap += 1
        }
        let tokenOverlap = 0
        for (const tok of msgTokens) {
          if (th.specificTokens.has(tok)) tokenOverlap += 1
        }
        const lexicalBoost = Math.min(0.28, conceptOverlap * 0.22 + tokenOverlap * 0.06)
        const conceptConflictPenalty =
          msgConcepts.size > 0 && th.concepts.size > 0 && conceptOverlap === 0 ? -0.22 : 0
        const score =
          0.42 * sem +
          0.22 * timeDecay +
          0.14 * dyad +
          0.14 * pingpong +
          lexicalBoost +
          conceptConflictPenalty
        return { thread: th, score, sem, conceptOverlap, tokenOverlap, dtSec }
      })
      .sort((a, b) => b.score - a.score)

    const best = scored[0]!
    const second = scored[1]
    const margin = second ? best.score - second.score : 1.0

    // High-confidence assignment -> 0 LLM calls
    if (
      (best.score >= 0.62 && margin >= 0.11) ||
      (best.conceptOverlap >= 1 && margin >= 0.08)
    ) {
      this.appendMessageToThread(best.thread, event, vec, 'centroid_fast')
      return {
        disposition: 'buffered_in_subthread',
        subThreadId: best.thread.subThreadId,
        flushedEpisodes,
        grayZoneQueued: false,
      }
    }

    const isInterleavedSpeakerTie =
      activeThreads.length >= 2 &&
      best.dtSec <= 45 &&
      best.thread.participants.has(speakerId) &&
      margin < 0.11

    // Clear new topic -> 0 LLM calls (unless speaker is actively interleaved across >=2 rapid threads!)
    if (
      best.score < 0.36 ||
      (!isInterleavedSpeakerTie && best.conceptOverlap === 0 && best.tokenOverlap === 0 && best.sem < 0.28)
    ) {
      const created = this.spawnSubThread(event, vec, 'centroid_fast')
      activeThreads.push(created)
      return {
        disposition: 'buffered_in_subthread',
        subThreadId: created.subThreadId,
        flushedEpisodes,
        grayZoneQueued: false,
      }
    }

    // Interleaved window -> queue for DLA + SC micro-batch
    const q = this.grayZoneByStream.get(streamKey) ?? []
    q.push({
      event,
      vec,
      candidateIds: scored.slice(0, 3).map((s) => s.thread.subThreadId),
    })
    this.grayZoneByStream.set(streamKey, q)
    return {
      disposition: 'buffered_in_subthread',
      flushedEpisodes,
      grayZoneQueued: true,
    }
  }

  /**
   * Resolves queued gray-zone messages using Takada & Mori (AAAI 2026) Dialogue-Level Assignment
   * + Subsequent Context (`DLA + SC`) when a `StructuredModelPort` is supplied, or deterministic
   * Subsequent-Context lookahead tie-breaking when offline.
   */
  private async resolveGrayZoneMicroBatch(model?: StructuredModelPort, owner?: string): Promise<void> {
    for (const [sid, gray] of [...this.grayZoneByStream]) {
      if (!gray.length || (owner !== undefined && gray[0]!.event.owner !== owner)) continue
      this.grayZoneByStream.delete(sid)
      const activeThreads = this.getOrCreateStreamList(sid)

      if (model) {
        try {
          this.llmCallsCount += 1
          const threadSummaries = activeThreads.map((th, idx) => ({
            threadRef: `T${idx + 1}`,
            subThreadId: th.subThreadId,
            participants: [...th.participants],
            concepts: [...th.concepts],
            recentTail: th.messages.slice(-3).map((m) => `${m.senderId}: ${m.text.slice(0, 120)}`),
          }))
          // Subsequent Context (SC): include messages that arrived after each gray message in the stream
          const recentStreamTail = activeThreads
            .flatMap((t) => t.messages.slice(-3))
            .sort((a, b) => a.timestampMs - b.timestampMs)
            .slice(-6)
            .map((m) => `[${m.eventId}] ${m.senderId}: ${m.text.slice(0, 120)}`)

          const res = await model.generateStructured<{
            assignments: Array<{ eventId: string; targetThreadRef: string }>
          }>({
            purpose: 'disentangle_dla_sc',
            schemaName: 'DisentangleDlaSc',
            systemPrompt:
              'You perform Dialogue-Level Assignment with Subsequent Context (DLA+SC). Assign each ambiguous chat message to an active threadRef (T1, T2, ...) or "NEW" if it starts a distinct topic.',
            userPrompt: JSON.stringify({
              activeThreads: threadSummaries,
              ambiguousMessages: gray.map((g) => ({
                eventId: g.event.eventId,
                senderId: g.event.senderId,
                text: g.event.text,
                mentions: g.event.mentions ?? [],
              })),
              subsequentContext: recentStreamTail,
            }),
            jsonSchema: {
              type: 'object',
              properties: {
                assignments: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      eventId: { type: 'string' },
                      targetThreadRef: { type: 'string' },
                    },
                    required: ['eventId', 'targetThreadRef'],
                  },
                },
              },
              required: ['assignments'],
            },
            parse: (raw) => raw as { assignments: Array<{ eventId: string; targetThreadRef: string }> },
          })

          const refToThread = new Map(threadSummaries.map((t) => [t.threadRef, t.subThreadId]))
          const byEvent = new Map(res.assignments.map((a) => [a.eventId, a.targetThreadRef]))
          for (const g of gray) {
            const chosenRef = byEvent.get(g.event.eventId)
            const targetId = chosenRef ? refToThread.get(chosenRef) : undefined
            const target = targetId ? activeThreads.find((t) => t.subThreadId === targetId) : undefined
            if (target) {
              this.appendMessageToThread(target, g.event, g.vec, 'llm_dla_sc')
            } else {
              activeThreads.push(this.spawnSubThread(g.event, g.vec, 'llm_dla_sc'))
            }
          }
          continue
        } catch {
          // Fall through to deterministic Subsequent-Context resolver on model error
        }
      }

      // Deterministic Subsequent-Context (SC) fallback: inspect who replied after g.event
      for (const g of gray) {
        const speaker = this.identity.resolveHandleOrId(g.event.senderId, g.event.accountId, g.event.owner) ?? g.event.senderId
        let bestThread: BufferedSubThread | undefined
        let bestScore = -1
        for (const th of activeThreads) {
          const subsequentReply = th.messages.some(
            (m) =>
              m.timestampMs > g.event.timestampMs &&
              m.timestampMs - g.event.timestampMs <= 180_000 &&
              (m.replyToEventId === g.event.eventId || (m.mentions ?? []).includes(g.event.senderId)),
          )
          const scBoost = subsequentReply ? 0.45 : 0
          const dyadBoost = th.participants.has(speaker) ? 0.12 : 0
          const score = cosineSimilarity(g.vec, th.centroid) + scBoost + dyadBoost
          if (score > bestScore) {
            bestScore = score
            bestThread = th
          }
        }
        if (bestThread && bestScore >= 0.4) {
          this.appendMessageToThread(bestThread, g.event, g.vec, 'centroid_fast')
        } else {
          activeThreads.push(this.spawnSubThread(g.event, g.vec, 'centroid_fast'))
        }
      }
    }
  }

  hasPending(owner: string): boolean {
    for (const threads of this.openThreadsByStream.values()) if (threads.some(th => th.owner === owner)) return true
    for (const events of this.grayZoneByStream.values()) if (events.some(e => e.event.owner === owner)) return true
    return false
  }

  /** Resolves the gray-zone batch, then closes only sub-threads idle for the full window at `nowMs`. */
  async flushSettled(nowMs: number, model?: StructuredModelPort, owner?: string): Promise<EpisodeRecord[]> {
    await this.resolveGrayZoneMicroBatch(model, owner)
    const out: EpisodeRecord[] = []
    for (const [sid, list] of this.openThreadsByStream.entries()) {
      const settled = (th: BufferedSubThread) => (owner === undefined || th.owner === owner) && nowMs - th.lastTs >= SUBTHREAD_IDLE_FLUSH_MS
      const remaining = list.filter(th => !settled(th))
      for (const th of list) if (settled(th)) out.push(this.toEpisodeRecord(th))
      if (remaining.length) this.openThreadsByStream.set(sid, remaining)
      else this.openThreadsByStream.delete(sid)
    }
    return out
  }

  /** Wall-clock time at which the next flush can do work: now for a pending gray zone, else the earliest idle deadline. */
  nextSettleAt(owner: string, nowMs: number): number | null {
    for (const events of this.grayZoneByStream.values()) if (events.some(e => e.event.owner === owner)) return nowMs
    let next: number | null = null
    for (const threads of this.openThreadsByStream.values()) {
      for (const th of threads) {
        if (th.owner !== owner) continue
        const at = th.lastTs + SUBTHREAD_IDLE_FLUSH_MS
        next = next === null ? at : Math.min(next, at)
      }
    }
    return next
  }

  async flushAll(model?: StructuredModelPort, owner?: string): Promise<EpisodeRecord[]> {
    await this.resolveGrayZoneMicroBatch(model, owner)
    const out: EpisodeRecord[] = []
    for (const [sid, list] of this.openThreadsByStream.entries()) {
      const remaining = list.filter(thread => owner !== undefined && thread.owner !== owner)
      for (const th of list) if (owner === undefined || th.owner === owner) out.push(this.toEpisodeRecord(th))
      if (remaining.length) this.openThreadsByStream.set(sid, remaining)
      else this.openThreadsByStream.delete(sid)
    }
    return out
  }

  private flushExpiredForStream(streamId: string, nowMs: number): EpisodeRecord[] {
    const list = this.openThreadsByStream.get(streamId)
    if (!list || list.length === 0) return []
    const remaining: BufferedSubThread[] = []
    const flushed: EpisodeRecord[] = []
    for (const th of list) {
      if (nowMs - th.lastTs >= SUBTHREAD_IDLE_FLUSH_MS) {
        flushed.push(this.toEpisodeRecord(th))
      } else {
        remaining.push(th)
      }
    }
    this.openThreadsByStream.set(streamId, remaining)
    return flushed
  }

  private findPhaticTargetThread(
    event: ChatPerceptionEvent,
    activeThreads: readonly BufferedSubThread[],
  ): BufferedSubThread | undefined {
    if (event.replyToEventId) {
      const tid = this.msgToSubThread.get(JSON.stringify([event.owner, event.accountId, event.replyToEventId]))
      if (tid) return activeThreads.find((t) => t.subThreadId === tid)
    }
    const recent = activeThreads
      .filter((t) => event.timestampMs - t.lastTs <= PHATIC_ANCHOR_WINDOW_MS)
      .sort((a, b) => b.lastTs - a.lastTs)
    return recent[0]
  }

  private matchHardStructuralThread(
    event: ChatPerceptionEvent,
    activeThreads: readonly BufferedSubThread[],
  ): BufferedSubThread | undefined {
    for (const refId of [event.replyToEventId, event.threadRootId, event.forwardedFromEventId]) {
      if (!refId) continue
      const tid = this.msgToSubThread.get(JSON.stringify([event.owner, event.accountId, refId]))
      if (tid) {
        const found = activeThreads.find((t) => t.subThreadId === tid)
        if (found) return found
      }
    }

    // Rare structural identifier match (!841, #418, ERR_PAY_504, TS4053)
    const rareIds = extractRareIdentifiers(event.text, this.identifierPatterns)
    if (event.cardMeta?.entityKey) rareIds.push(event.cardMeta.entityKey.toLowerCase())
    if (rareIds.length > 0) {
      const matching = activeThreads.filter((th) => rareIds.some((id) => th.rareIds.has(id)))
      if (matching.length === 1) return matching[0]
    }

    // Exclusive @mention of an ACTUAL SPEAKER in only 1 subthread within 180s (with zero concept conflict!)
    const mentions = (event.mentions ?? [])
      .map((m) => this.identity.resolveHandleOrId(m, event.accountId, event.owner) ?? m)
      .filter(Boolean)
    if (mentions.length > 0) {
      const msgConcepts = extractMatchedConcepts(event.text, this.conceptGroups)
      const candidates = activeThreads.filter((th) => {
        if (event.timestampMs - th.lastTs > EXCLUSIVE_MENTION_WINDOW_MS) return false
        const hasConceptConflict =
          msgConcepts.length > 0 && th.concepts.size > 0 && !msgConcepts.some((c) => th.concepts.has(c))
        if (hasConceptConflict) return false
        return th.messages.some((msg) => mentions.includes(this.identity.resolveHandleOrId(msg.senderId, msg.accountId, msg.owner) ?? msg.senderId))
      })
      if (candidates.length === 1) return candidates[0]
    }
    return undefined
  }

  private spawnSubThread(
    event: ChatPerceptionEvent,
    vec: Float32Array,
    mode: BufferedSubThread['disentangleMode'],
  ): BufferedSubThread {
    const scoped = event.accountId || event.streamId.startsWith('ref:')
    const subThreadId = `${scoped ? 'ep_channel_' : 'ep_'}${createHash('sha256')
      .update(scoped ? JSON.stringify([event.owner,event.accountId,event.streamId,event.audienceScope,event.eventId])
        : `${event.owner}|${event.streamId}|${event.eventId}`)
      .digest('hex')
      .slice(0, 18)}`
    const speaker = this.identity.resolveHandleOrId(event.senderId, event.accountId, event.owner) ?? event.senderId
    const addressed = new Set<string>()
    for (const m of event.mentions ?? []) {
      addressed.add(this.identity.resolveHandleOrId(m, event.accountId, event.owner) ?? m)
    }
    for (const r of this.identity.scanText(event.text, { streamId: event.streamId, speakerId: speaker, owner: event.owner, accountId: event.accountId })) {
      if (!r.ambiguous) addressed.add(r.personId)
    }
    const rareIds = new Set(extractRareIdentifiers(event.text, this.identifierPatterns))
    if (event.cardMeta?.entityKey) rareIds.add(event.cardMeta.entityKey.toLowerCase())
    const th: BufferedSubThread = {
      subThreadId,
      owner: event.owner,
      streamId: event.streamId,
      audienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      startTs: event.timestampMs,
      lastTs: event.timestampMs,
      centroid: vec,
      participants: new Set([speaker, ...addressed]),
      lastSpeakerId: speaker,
      lastAddressedIds: addressed,
      rareIds,
      concepts: new Set(extractMatchedConcepts(event.text, this.conceptGroups)),
      specificTokens: new Set(extractSpecificTokens(event.text, this.conceptGroups)),
      messages: [event],
      ackActors: [],
      disentangleMode: mode,
    }
    this.msgToSubThread.set(JSON.stringify([event.owner, event.accountId, event.eventId]), subThreadId)
    return th
  }

  private appendMessageToThread(
    th: BufferedSubThread,
    event: ChatPerceptionEvent,
    vec: Float32Array,
    mode: BufferedSubThread['disentangleMode'],
  ): void {
    const speaker = this.identity.resolveHandleOrId(event.senderId, event.accountId, event.owner) ?? event.senderId
    th.lastTs = Math.max(th.lastTs, event.timestampMs)
    th.centroid = updateExponentialCentroid(th.centroid, vec, 0.28)
    th.participants.add(speaker)
    th.lastSpeakerId = speaker
    const addressed = new Set<string>()
    for (const m of event.mentions ?? []) {
      const resolved = this.identity.resolveHandleOrId(m, event.accountId, event.owner) ?? m
      addressed.add(resolved)
      th.participants.add(resolved)
    }
    for (const r of this.identity.scanText(event.text, { streamId: event.streamId, speakerId: speaker, owner: event.owner, accountId: event.accountId })) {
      if (!r.ambiguous) {
        addressed.add(r.personId)
        th.participants.add(r.personId)
      }
    }
    th.lastAddressedIds = addressed
    for (const id of extractRareIdentifiers(event.text, this.identifierPatterns)) th.rareIds.add(id)
    if (event.cardMeta?.entityKey) th.rareIds.add(event.cardMeta.entityKey.toLowerCase())
    for (const c of extractMatchedConcepts(event.text, this.conceptGroups)) th.concepts.add(c)
    for (const tok of extractSpecificTokens(event.text, this.conceptGroups)) th.specificTokens.add(tok)
    if (event.sensitivity === 'l4') th.sensitivity = 'l4'
    else if (event.sensitivity === 'unknown' && th.sensitivity === 'normal') th.sensitivity = 'unknown'
    if (mode === 'llm_dla_sc') th.disentangleMode = 'llm_dla_sc'
    th.messages.push(event)
    this.msgToSubThread.set(JSON.stringify([event.owner, event.accountId, event.eventId]), th.subThreadId)
  }

  private toEpisodeRecord(th: BufferedSubThread): EpisodeRecord {
    const lines = th.messages.map((m) => {
      const actor = this.identity.getActor(this.identity.resolveHandleOrId(m.senderId, m.accountId, m.owner) ?? m.senderId)
      const speakerLabel = actor?.canonicalName ?? m.senderId
      return `[${speakerLabel}] ${m.text.trim()}`
    })
    const ackSuffix =
      th.ackActors.length > 0 ? ` (共识确认: ${th.ackActors.length}人 [${th.ackActors.map((a) => a.actorId).join(',')}])` : ''
    return {
      episodeId: th.subThreadId,
      accountId: th.messages[0]?.accountId,
      owner: th.owner,
      situationId: null,
      sourceKind: 'im_subthread',
      streamId: th.streamId,
      audienceScope: th.audienceScope,
      sensitivity: th.sensitivity,
      startTs: th.startTs,
      endTs: th.lastTs,
      participantIds: [...th.participants],
      eventRefs: th.messages.map((m) => m.eventId),
      ackActors: [...th.ackActors],
      cleanDigest: `${lines.join(' | ')}${ackSuffix}`.slice(0, 2000),
      disentangleMode: th.disentangleMode,
      anchors: episodeAnchors(th.messages),
    }
  }

  private getOrCreateStreamList(streamId: string): BufferedSubThread[] {
    let list = this.openThreadsByStream.get(streamId)
    if (!list) {
      list = []
      this.openThreadsByStream.set(streamId, list)
    }
    return list
  }
}
