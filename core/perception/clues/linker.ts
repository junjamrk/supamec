import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import type { ArtifactPerceptionEvent, ChatPerceptionEvent, EpisodeRecord, RelationKind } from '../types.ts'
import { type Anchor, anchorsFromRefs, extractAnchorSpans } from './anchors.ts'
import { ClueIndex } from './clue-index.ts'

/** Explicit relation cues. Anchors inside them relate two clues instead of identifying one. */
const BLOCKS_CUE = /(?:blocked\s+by|depends\s+on|waiting\s+(?:on|for)|阻塞于|被.{0,6}阻塞|依赖于?|卡在)\s*[:：]?\s*$/iu
const FOLLOWS_CUE = /(?:follow[-\s]?up\s+(?:to|of|on)|continu(?:es|ation\s+of)|supersedes|replaces|接续|跟进|延续)\s*[:：]?\s*$/iu
const CUE_WINDOW = 48

export interface RelatedAnchors { identity: Anchor[], blocks: Anchor[], follows: Anchor[] }

/** Splits a text's anchors into identity anchors and those named as a blocker or predecessor. */
export function classifyAnchors(text: string): RelatedAnchors {
  const identity = new Set<Anchor>(), blocks = new Set<Anchor>(), follows = new Set<Anchor>()
  for (const { anchor, index } of extractAnchorSpans(text)) {
    const before = text.slice(Math.max(0, index - CUE_WINDOW), index)
    if (BLOCKS_CUE.test(before)) blocks.add(anchor)
    else if (FOLLOWS_CUE.test(before)) follows.add(anchor)
    else identity.add(anchor)
  }
  for (const a of [...blocks, ...follows]) identity.delete(a)
  return { identity: [...identity], blocks: [...blocks], follows: [...follows] }
}

export interface ClueResolution {
  situationId: string
  anchor: Anchor
  /** Other live situations that share an identity anchor and are therefore the same clue. */
  merge: string[]
}

export interface EpisodeAnchors extends RelatedAnchors {
  /** Native thread keys this episode continues (reply targets, thread roots). */
  threads: Anchor[]
}

/** Anchors of a buffered sub-thread, taken from full texts (the digest is truncated). */
export function episodeAnchors(messages: readonly Pick<ChatPerceptionEvent, 'text' | 'threadRootId' | 'replyToEventId'>[]): EpisodeAnchors {
  const identity = new Set<Anchor>(), blocks = new Set<Anchor>(), follows = new Set<Anchor>(), threads = new Set<Anchor>()
  for (const m of messages) {
    const related = classifyAnchors(m.text)
    related.identity.forEach(a => identity.add(a))
    related.blocks.forEach(a => blocks.add(a))
    related.follows.forEach(a => follows.add(a))
    if (m.threadRootId) threads.add(`thread:${m.threadRootId}`)
    if (m.replyToEventId) threads.add(`thread:${m.replyToEventId}`)
  }
  return { identity: [...identity], blocks: [...blocks], follows: [...follows], threads: [...threads] }
}

/** Artifacts declare their refs (URL, `owner/repo#n`, SHAs, thread roots); all are identity anchors. */
export function artifactAnchors(event: Pick<ArtifactPerceptionEvent, 'artifactKey' | 'explicitRefs'>): EpisodeAnchors {
  return { identity: anchorsFromRefs([event.artifactKey, ...(event.explicitRefs ?? [])]), blocks: [], follows: [], threads: [] }
}

/**
 * Stage 0 of clue resolution: native threads and hard anchors, before any retrieval or model.
 * Writes happen only in `commitEpisode`/`recordArtifact`, inside the caller's sync transaction.
 */
export class ClueLinker {
  readonly index: ClueIndex
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.index = new ClueIndex(db)
  }

  resolve(episode: EpisodeRecord): ClueResolution | null {
    const anchors = episode.anchors
    if (!anchors) return null
    const lookup = [...anchors.threads, ...anchors.identity]
    const match = this.index.match(episode.owner, lookup)
    const [first, ...rest] = match.situations
    if (!first || !match.anchor) return null
    return { situationId: first, anchor: match.anchor, merge: rest }
  }

  commitEpisode(episode: EpisodeRecord, situationId: string, merge: readonly string[]): void {
    const anchors = episode.anchors
    if (!anchors) return
    for (const other of merge) this.index.union(episode.owner, situationId, other, `shared anchor via ${episode.episodeId}`, episode.endTs)
    const canonical = this.index.find(episode.owner, situationId)
    const own = [...anchors.identity, ...anchors.threads, ...episode.eventRefs.map(ref => `thread:${ref}` as Anchor)]
    this.index.record(episode.owner, `sit:${canonical}`, own, episode.streamId, episode.endTs)
    this.relate(episode, canonical, anchors.blocks, 'BLOCKS')
    this.relate(episode, canonical, anchors.follows, 'FOLLOWS')
  }

  private relate(episode: EpisodeRecord, situationId: string, anchors: readonly Anchor[], kind: Extract<RelationKind, 'BLOCKS' | 'FOLLOWS'>) {
    if (!anchors.length) return
    const target = this.index.match(episode.owner, anchors)
    for (const other of target.situations) {
      if (other === situationId) continue
      const edgeId = `edge_${createHash('sha256').update(`${episode.owner}|${situationId}|${other}|${kind}`).digest('hex').slice(0, 24)}`
      this.db.prepare(`INSERT OR IGNORE INTO situation_edges(edge_id, owner, src_node, dst_node, relation_kind, trust_tier,
          confidence, rationale, source_episode_id, source_audience_scope, sensitivity, t_valid_from, t_created_at)
        VALUES (?,?,?,?,?,'hard_structural',1,?,?,?,?,?,?)`).run(edgeId, episode.owner, `sit:${situationId}`, `sit:${other}`, kind,
        `explicit ${kind.toLowerCase()} anchor ${target.anchor ?? ''}`, episode.episodeId, episode.audienceScope,
        episode.sensitivity, episode.endTs, episode.endTs)
    }
  }
}
